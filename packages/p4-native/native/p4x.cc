// rip4 native shim over the public P4API. See p4x.h for the contract.
#include "p4x.h"

#include <clientapi.h>
#include <clientmerge.h>
#include <clientprog.h>
#include <debug.h>

#include <atomic>
#include <chrono>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;
constexpr size_t kBatch = 64 * 1024;
constexpr size_t kMaxBatch = 16 * 1024 * 1024;
// A record must fit next to a batch that is just under kBatch.
constexpr size_t kMaxRecord = kMaxBatch - kBatch;
constexpr auto kFlushAfter = std::chrono::milliseconds(50);

// ClientUser takes ownership of the handler passed to SetSSOHandler: observed
// on the pinned 2026.1/3141402 SDK, ~ClientUser deletes it (the header states
// ownership only for ClientTransfer). One handler is set per StreamingUser.
class ExternalSSO final : public ClientSSO {
  public:
    ClientSSOStatus Authorize(StrDict &, int, StrBuf &result) override {
        result.Set("rip4: Perforce SSO requires your usual Perforce login tool.");
        return CSS_FAIL;
    }
};

// Parallel sync and submit: P4API's own transfer threads (observed on
// 2026.1/3141402, ThreadedTransfer in clientReceiveFiles) call this ClientUser
// and its KeepAlive while the thread that called p4x_run waits in join(). The
// output and prompt callbacks are Bun FFI callbacks bound to that waiting
// thread, so calling them from a transfer thread deadlocks. Every entry point
// therefore takes one lock, and only the owning thread flushes or prompts;
// other threads buffer and read the shared cancel word.
class StreamingUser final : public ClientUser, public KeepAlive {
  public:
    StreamingUser(const char *input, size_t length, const volatile int32_t *cancel,
                  p4x_output output, p4x_prompt prompt, bool enableProgress)
        : form(input ? input : "", input ? length : 0), send(output), cancel(cancel),
          ask(prompt), progressEnabled(enableProgress), last(Clock::now()),
          ownerThread(std::this_thread::get_id()) {
        SetSSOHandler(new ExternalSSO());
    }

    void HandleUrl(const StrPtr *) override {
        Guard hold(lock);
        const char *text = "rip4: Perforce SSO requires your usual Perforce login tool.";
        OutputError(text);
        // Flush the diagnostic and stop KeepAlive so P4API aborts instead of
        // waiting on a browser-based SSO server (Helix Authentication Service).
        if (flush()) urlRejected = true;
        stopped = true;
    }
    int PollMs() override { return 25; }
    // The keep-alive poll: P4API calls this while it waits on the server, so
    // a quiet stream still delivers what it has every kFlushAfter.
    int IsAlive() override {
        Guard hold(lock);
        if (live() && !out.empty() && Clock::now() - last >= kFlushAfter) flush();
        return !stopped;
    }
    bool live() {
        Guard hold(lock);
        if (!stopped && cancel) {
            const int32_t requested = *cancel;
            std::atomic_thread_fence(std::memory_order_acquire);
            if (requested) stopped = true;
        }
        return !stopped;
    }
    bool oversized() {
        Guard hold(lock);
        return oversize;
    }
    bool rejectedUrl() {
        Guard hold(lock);
        return urlRejected;
    }
    bool flush() {
        Guard hold(lock);
        if (!live()) return false;
        if (!owner()) return true; // the owner sends it after join()
        first = false;
        last = Clock::now();
        if (!out.empty()) {
            stopped = !send(reinterpret_cast<const uint8_t *>(out.data()), out.size());
            out.clear();
        }
        return !stopped;
    }
    void InputData(StrBuf *buffer, Error *) override { buffer->Set(form.data(), (p4size_t)form.size()); }

    void OutputStat(StrDict *values) override {
        Guard hold(lock);
        if (!begin(P4X_STAT)) return;
        size_t countAt = out.size();
        u32(0);
        uint32_t count = 0;
        StrRef key, value;
        for (int i = 0; values->GetVar(i, key, value); ++i) {
            if (key == "func" || key == "specdef" || key == "specFormatted") continue;
            if (key == "clientFile") resolving.assign(value.Text(), value.Length());
            bytes(key.Text(), key.Length());
            bytes(value.Text(), value.Length());
            if (stopped) return;
            ++count;
        }
        for (unsigned i = 0; i < 4; ++i) out[countAt + i] = (char)(count >> (8 * i));
        emit();
    }

    void OutputInfo(char level, const char *data) override {
        Guard hold(lock);
        if (!begin(P4X_INFO)) return;
        u32((uint32_t)(level >= '0' && level <= '9' ? level - '0' : 0));
        bytes(data, std::strlen(data));
        emit();
    }

    void HandleError(Error *error) override { message(error); }
    void Message(Error *error) override {
        if (error->IsInfo()) {
            StrBuf text;
            error->Fmt(&text, EF_PLAIN);
            OutputInfo((char)('0' + error->GetGeneric()), text.Text());
        } else message(error);
    }
    void OutputError(const char *text) override { message(3, 0, {}, text, std::strlen(text)); }
    void OutputText(const char *data, int length) override { payload(P4X_TEXT, data, length); }
    void OutputBinary(const char *data, int length) override { payload(P4X_BINARY, data, length); }

    void Prompt(Error *msg, StrBuf &response, int secret, Error *e) override {
        StrBuf text;
        msg->Fmt(&text, EF_PLAIN);
        Prompt(text, response, secret, e);
    }
    void Prompt(Error *msg, StrBuf &response, int secret, int, Error *e) override {
        Prompt(msg, response, secret, e);
    }
    void Prompt(const StrPtr &msg, StrBuf &response, int secret, Error *e) override {
        response.Clear();
        if (!owner()) return refuse(e);
        char answer[4096] = {};
        const int n = flush() ? ask(P4X_PROMPT_TEXT, msg.Text(), msg.Length(), secret, answer, sizeof(answer)) : -1;
        if (n >= 0 && (size_t)n < sizeof(answer)) response.Set(answer, (p4size_t)n);
        else refuse(e);
        volatile char *wipe = answer;
        for (size_t i = 0; i < sizeof(answer); ++i) wipe[i] = 0;
    }
    void Prompt(const StrPtr &msg, StrBuf &response, int secret, int, Error *e) override {
        Prompt(msg, response, secret, e);
    }
    void Edit(FileSys *, Error *e) override { refuse(e); }
    // Stock -a modes call ClientMerge::AutoResolve -- no interactive input.
    // Action resolves are not supported by rip4; never prompt or choose for one.
    // Observed on 2026.1/3141402: P4API calls this only for a resolve without
    // an -a flag (move, filetype ...); after the skip the server reports
    // "<file> - resolve skipped.", so say why first.
    int Resolve(ClientResolveA *resolve, int, Error *) override {
        StrBuf type;
        resolve->GetType().Fmt(&type, EF_PLAIN);
        // The resolve record (with clientFile) precedes this callback.
        std::string text = "rip4: " + (resolving.empty() ? std::string("this file") : resolving) +
                           " needs an action resolve";
        if (type.Length()) text.append(" (").append(type.Text(), type.Length()).append(")");
        text.append("; use stock p4 to resolve it.");
        message(E_WARN, 0, {}, text.data(), text.size());
        return CMS_SKIP;
    }
    void Merge(FileSys *, FileSys *, FileSys *, FileSys *, Error *e) override { refuse(e); }
    int Resolve(ClientMerge *merge, Error *e) override {
        if (!mergeManual || !owner() || !live()) return CMS_SKIP;
        FileSys *files[] = {merge->GetBaseFile(), merge->GetYourFile(),
                            merge->GetTheirFile(), merge->GetResultFile()};
        std::string request;
        for (FileSys *file : files) {
            if (!file) return CMS_SKIP; // no safe three-way merge for this type
            const std::string name = file->Name();
            if (name.empty() || name.find_first_of("\r\n") != std::string::npos) return CMS_SKIP;
            if (!request.empty()) request.append("\n");
            request.append(name);
        }
        char answer[16] = {};
        const int n = flush() ? ask(P4X_PROMPT_MERGE, request.data(), request.size(), 0, answer, sizeof(answer)) : -1;
        if (n != 6 || std::memcmp(answer, "accept", 6) != 0 || !live()) return CMS_SKIP;
        if (!merge->IsAcceptable()) {
            e->Set(E_FAILED, "rip4: merge result still contains Perforce conflict markers");
            return CMS_SKIP;
        }
        return CMS_EDIT;
    }
    void enableManualMerge() { mergeManual = true; }
    int ProgressIndicator() override { return progressEnabled; }
    ClientProgress *CreateProgress(int type) override;
    ClientProgress *CreateProgress(int type, P4INT64 size) override;

    void progress(unsigned unit, uint64_t done, uint64_t total, bool finished, const std::string &description) {
        Guard hold(lock);
        if (!unit || !owner() || !begin(P4X_PROGRESS)) return;
        u32(unit);
        u64(done);
        u64(total);
        u32(finished ? 1 : 0);
        bytes(description.data(), description.size());
        flush();
    }

  private:
    using Guard = std::lock_guard<std::recursive_mutex>;
    std::recursive_mutex lock;
    std::string out;
    std::string form;
    p4x_output send;
    const volatile int32_t *cancel;
    p4x_prompt ask;
    bool progressEnabled;
    bool stopped = false;
    bool oversize = false;
    bool urlRejected = false;
    bool mergeManual = false;
    std::string resolving; // clientFile of the last tagged record
    bool first = true;
    Clock::time_point last;
    const std::thread::id ownerThread;
    size_t recordAt = 0;
    bool owner() const { return std::this_thread::get_id() == ownerThread; }
    bool begin(int kind) {
        if (!live()) return false;
        // Transfer threads cannot flush; bound what they may buffer.
        if (!owner() && out.size() >= kMaxBatch - kBatch) {
            oversize = stopped = true;
            return false;
        }
        recordAt = out.size();
        out.push_back((char)kind);
        return true;
    }
    void emit() {
        if (first || out.size() >= kBatch || Clock::now() - last >= kFlushAfter) flush();
    }
    // One server error can carry several parts (one ErrorId each) that Fmt
    // joins into one text. Report every part's code, in GetId order: observed
    // on 2026.1/3141402, a refused submit puts the generic "Submit failed"
    // (7210) first and the reason after it.
    void message(Error *error) {
        StrBuf text;
        error->Fmt(&text, EF_PLAIN);
        std::vector<uint32_t> ids;
        for (int i = 0; i < error->GetErrorCount(); ++i)
            if (ErrorId *id = error->GetId(i)) ids.push_back((uint32_t)id->UniqueCode());
        message(error->GetSeverity(), error->GetGeneric(), ids, text.Text(), text.Length());
    }
    void message(unsigned severity, unsigned generic, const std::vector<uint32_t> &ids, const char *text,
                 size_t length) {
        Guard hold(lock);
        if (!begin(P4X_MESSAGE)) return;
        u32(severity);
        u32(generic);
        u32((uint32_t)ids.size());
        for (uint32_t id : ids) u32(id);
        bytes(text, length);
        emit();
    }
    void refuse(Error *e) {
        if (e) e->Set(E_FAILED, "rip4: interactive input was not provided");
    }
    void u32(uint32_t value) { for (unsigned i = 0; i < 4; ++i) out.push_back((char)(value >> (8 * i))); }
    void u64(uint64_t value) { for (unsigned i = 0; i < 8; ++i) out.push_back((char)(value >> (8 * i))); }
    void bytes(const char *data, size_t length) {
        if (stopped) return;
        if (length > kMaxRecord || out.size() - recordAt + 4 + length > kMaxRecord) {
            oversize = stopped = true;
            return;
        }
        u32((uint32_t)length);
        if (length) out.append(data, length);
    }
    void payload(int kind, const char *data, int length) {
        Guard hold(lock);
        for (int offset = 0; offset < length;) {
            int n = length - offset;
            if (n > (int)kBatch) n = (int)kBatch;
            if (!begin(kind)) return;
            bytes(data + offset, (size_t)n);
            emit();
            offset += n;
        }
    }
};

class TransferProgress final : public ClientProgress {
  public:
    TransferProgress(StreamingUser &owner, int type, P4INT64 size)
        : owner(owner), unit(type == CPT_FILESTRANS ? 1 : 0), expected(size > 0 ? (uint64_t)size : 0) {}
    void Description(const StrPtr *description, int units) override {
        if (description) name.assign(description->Text(), description->Length());
        if (units == CPU_FILES) unit = 1;
        else if (units == CPU_KBYTES) { unit = 2; scale = 1024; }
        else if (units == CPU_MBYTES) { unit = 2; scale = 1024 * 1024; }
    }
    void Total(long total) override { limit = total > 0 ? (uint64_t)total : 0; }
    int Update(long position) override {
        done = position > 0 ? (uint64_t)position : 0;
        emit(false);
        return owner.live() ? 0 : 1;
    }
    void Done(int fail) override { if (!fail) emit(true); }
  private:
    StreamingUser &owner;
    unsigned unit;
    uint64_t scale = 1, expected = 0, limit = 0, done = 0;
    std::string name;
    void emit(bool finished) {
        const uint64_t total = unit == 2 && expected ? expected : limit * scale;
        owner.progress(unit, total && finished ? total : done * scale, total, finished, name);
    }
};

ClientProgress *StreamingUser::CreateProgress(int type) { return new TransferProgress(*this, type, 0); }
ClientProgress *StreamingUser::CreateProgress(int type, P4INT64 size) { return new TransferProgress(*this, type, size); }

void fail(char *err, size_t length, const char *text) {
    if (err && length) {
        std::strncpy(err, text, length - 1);
        err[length - 1] = 0;
    }
}

void fail(char *err, size_t length, Error &error) {
    StrBuf text;
    error.Fmt(&text, EF_PLAIN);
    fail(err, length, text.Text());
}

// How long ClientApi::Init may take. Init waits for the server's first reply,
// so a server that accepts and never answers would hold it for ever.
constexpr auto kConnectTimeout = std::chrono::seconds(10);

// Observed on 2026.1/3141402 with a local listener that accepts and never
// answers: Init polls a KeepAlive set before it (the header asks for SetBreak
// after Init, which covers commands only), so a cancel or deadline stops a
// plain connect. The TLS handshake inside Init does not poll; it is bounded by
// the ssl.client.timeout tunable instead ("Timeout in seconds for SSL handshake
// negotiation on client connects", p4 help undoc; stock default 30 s). The
// tunable net.maxwait is not usable: the connection keeps it for every later
// read, so it would also end a long quiet command.
class ConnectBreak final : public KeepAlive {
  public:
    explicit ConnectBreak(const volatile int32_t *cancel) : cancel(cancel), deadline(Clock::now() + kConnectTimeout) {}
    int PollMs() override { return 25; }
    int IsAlive() override {
        if (!cancelled && cancel) {
            const int32_t requested = *cancel;
            std::atomic_thread_fence(std::memory_order_acquire);
            if (requested) cancelled = true;
        }
        if (!cancelled && Clock::now() >= deadline) expired = true;
        return !cancelled && !expired;
    }
    bool cancelled = false;
    bool expired = false;

  private:
    const volatile int32_t *cancel;
    Clock::time_point deadline;
};

std::once_flag tlsTimeout;

}  // namespace

struct p4x_conn {
    ClientApi api;
};

extern "C" {

uint32_t p4x_abi_version(void) { return P4X_ABI_VERSION; }

p4x_conn *p4x_connect(const char *settings, size_t settings_len, const volatile int32_t *cancel, char *err,
                      size_t err_len) {
    std::call_once(tlsTimeout, [] {
        if (!p4tunable.IsSet("ssl.client.timeout")) p4tunable.Set("ssl.client.timeout=10");
    });
    p4x_conn *conn = new p4x_conn();
    std::string prog = "rip4", version = "0";
    for (size_t at = 0; at < settings_len;) {
        std::string entry(settings + at);
        at += entry.size() + 1;
        size_t eq = entry.find('=');
        if (eq == std::string::npos) continue;
        std::string key = entry.substr(0, eq), value = entry.substr(eq + 1);
        const char *v = value.c_str();
        if (key == "port") conn->api.SetPort(v);
        else if (key == "user") conn->api.SetUser(v);
        else if (key == "client") conn->api.SetClient(v);
        else if (key == "cwd") conn->api.SetCwd(v);
        else if (key == "host") conn->api.SetHost(v);
        else if (key == "charset") conn->api.SetCharset(v);
        else if (key == "tickets") conn->api.SetTicketFile(v);
        else if (key == "trust") conn->api.SetTrustFile(v);
        else if (key == "enviro") conn->api.SetEnviroFile(v);
        else if (key == "prog") prog = value;
        else if (key == "version") version = value;
    }
    conn->api.SetProtocol("tag", "");
    conn->api.SetProtocol("enableStreams", "");
    Error error;
    ConnectBreak guard(cancel);
    conn->api.SetBreak(&guard);
    conn->api.Init(&error);
    conn->api.SetBreak(nullptr);
    if (error.Test() || guard.cancelled || guard.expired) {
        // A broken-off Init reports no error; the connection is dropped.
        if (guard.cancelled) fail(err, err_len, "rip4: connect cancelled");
        else if (guard.expired) fail(err, err_len, "rip4: the server accepted the connection but did not answer within 10 seconds");
        else fail(err, err_len, error);
        delete conn;
        return nullptr;
    }
    // Per the public header, SetProg must follow Init.
    conn->api.SetProg(prog.c_str());
    conn->api.SetVersion(version.c_str());
    return conn;
}

void p4x_set_client(p4x_conn *conn, const char *client) { conn->api.SetClient(client); }
void p4x_set_cwd(p4x_conn *conn, const char *cwd) { conn->api.SetCwd(cwd); }

int p4x_run(p4x_conn *conn, const char *command, const char *args, size_t args_len,
            const char *input, size_t input_len, const volatile int32_t *cancel,
            p4x_output output, p4x_prompt prompt, int progress) {
    std::vector<std::string> words;
    for (size_t at = 0; at < args_len;) {
        words.emplace_back(args + at);
        at += words.back().size() + 1;
    }
    std::vector<char *> argv;
    for (std::string &word : words) argv.push_back(word.data());
    StreamingUser ui(input, input_len, cancel, output, prompt, progress != 0);
    if (std::strcmp(command, "resolve") == 0) ui.enableManualMerge();
    conn->api.SetBreak(&ui);
    conn->api.SetArgv((int)argv.size(), argv.data());
    conn->api.Run(command, &ui);
    conn->api.SetBreak(nullptr);
    if (ui.oversized()) return P4X_RUN_OVERSIZE;
    if (ui.rejectedUrl()) return P4X_RUN_STOPPED;
    if (!ui.flush()) return P4X_RUN_CANCELLED;
    return conn->api.Dropped() ? P4X_RUN_DISCONNECTED : P4X_RUN_COMPLETE;
}

int p4x_disconnect(p4x_conn *conn) {
    Error error;
    conn->api.Final(&error);
    int failed = error.Test();
    delete conn;
    return failed;
}

}  // extern "C"
