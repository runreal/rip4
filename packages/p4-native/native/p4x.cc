// rip4 native shim over the public P4API. See p4x.h for the contract.
#include "p4x.h"

#include <clientapi.h>
#include <clientmerge.h>
#include <clientprog.h>
#include <debug.h>
#include <diff.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <process.h>
#include <windows.h>
#else
#include <pthread.h>
#endif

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

// Where a running command's output and prompts go. Prompts, and output unless
// anyThread() says otherwise, come from the thread that runs the command only.
// StreamingUser makes the calls of output() one at a time.
class StreamingSink {
  public:
    virtual ~StreamingSink() = default;
    // Returns false to stop the command.
    virtual bool output(std::string &bytes) = 0;
    // Whether output() may be called, and may wait, on any thread.
    virtual bool anyThread() const { return false; }
    // Returns the answer's length, or -1 to refuse.
    virtual int prompt(int kind, const char *text, size_t length, int noEcho, char *answer, size_t capacity) = 0;
};

// p4x_run: the caller's callbacks.
class CallbackSink final : public StreamingSink {
  public:
    CallbackSink(p4x_output output, p4x_prompt prompt) : send(output), ask(prompt) {}
    bool output(std::string &bytes) override {
        return send(reinterpret_cast<const uint8_t *>(bytes.data()), bytes.size()) != 0;
    }
    int prompt(int kind, const char *text, size_t length, int noEcho, char *answer, size_t capacity) override {
        return ask(kind, text, length, noEcho, answer, capacity);
    }

  private:
    p4x_output send;
    p4x_prompt ask;
};

// The compiler may not drop these writes, unlike a memset before a free.
void wipe(char *data, size_t length) {
    volatile char *at = data;
    for (size_t i = 0; i < length; ++i) at[i] = 0;
}

// The entries of a buffer in which each ends with a NUL. The last one may lack it.
std::vector<std::string> entries(const char *data, size_t length) {
    std::vector<std::string> found;
    for (size_t at = 0; data && at < length;) {
        const void *end = std::memchr(data + at, 0, length - at);
        const size_t size = end ? (size_t)(static_cast<const char *>(end) - (data + at)) : length - at;
        found.emplace_back(data + at, size);
        at += size + 1;
    }
    return found;
}

// An exception, in practice std::bad_alloc, must not leave a C function or a thread:
// that would end the process and every other session in it.
template <typename Result, typename Body> Result guarded(Result failed, Body body) noexcept {
    try {
        return body();
    } catch (...) {
        return failed;
    }
}

// Reads a cancellation word (it may be NULL) that another thread may be setting.
bool requested(const volatile int32_t *word) {
    if (!word) return false;
#if defined(_MSC_VER)
    const int32_t value = *word; // MSVC does not tear or drop a volatile read
    std::atomic_thread_fence(std::memory_order_acquire);
    return value != 0;
#else
    return __atomic_load_n(word, __ATOMIC_ACQUIRE) != 0;
#endif
}

// Parallel sync and submit: P4API's own transfer threads (observed on
// 2026.1/3141402, ThreadedTransfer in clientReceiveFiles) call this ClientUser
// and its KeepAlive while the thread that runs the command waits in join(). The
// callbacks of p4x_run may be bound to that waiting thread, so calling them from
// a transfer thread can deadlock. Every entry point therefore takes one lock,
// and for such a sink the other threads buffer, up to a limit, and read the
// shared cancel word. The queue of p4x_exec takes output from any thread. Observed
// there: the record of each file comes on the owning thread, but the error of each
// file that could not be written comes on a transfer thread, so a sync can have as
// many of those as files. A transfer thread that waits for room in the queue holds
// the lock; the thread that polls never takes it, and a cancel ends the wait.
class StreamingUser final : public ClientUser, public KeepAlive {
  public:
    StreamingUser(const char *input, size_t length, const volatile int32_t *cancel,
                  StreamingSink &sink, bool enableProgress)
        : form(input ? input : "", input ? length : 0), sink(sink), cancel(cancel),
          progressEnabled(enableProgress), last(Clock::now()),
          ownerThread(std::this_thread::get_id()) {
        SetSSOHandler(new ExternalSSO());
    }

    void HandleUrl(const StrPtr *) override {
        contained([&] {
            Guard hold(lock);
            const char *text = "rip4: Perforce SSO requires your usual Perforce login tool.";
            OutputError(text);
            // Flush the diagnostic and stop KeepAlive so P4API aborts instead of
            // waiting on a browser-based SSO server (Helix Authentication Service).
            if (flush()) urlRejected = true;
            stopped = true;
        });
    }
    int PollMs() override { return 25; }
    // The keep-alive poll: P4API calls this while it waits on the server, so
    // a quiet stream still delivers what it has every kFlushAfter.
    int IsAlive() override {
        contained([&] {
            Guard hold(lock);
            if (live() && !out.empty() && Clock::now() - last >= kFlushAfter) flush();
        });
        return live();
    }
    bool live() {
        Guard hold(lock);
        if (!stopped && requested(cancel)) stopped = true;
        return !stopped;
    }
    bool hasFailed() {
        Guard hold(lock);
        return failed;
    }
    bool oversized() {
        Guard hold(lock);
        return oversize;
    }
    bool backlogged() {
        Guard hold(lock);
        return backlog;
    }
    bool rejectedUrl() {
        Guard hold(lock);
        return urlRejected;
    }
    bool flush() {
        Guard hold(lock);
        if (!live()) return false;
        if (!sends()) return true; // the owner sends it after join()
        first = false;
        last = Clock::now();
        if (!out.empty()) {
            stopped = !sink.output(out);
            out.clear();
        }
        return !stopped;
    }
    void InputData(StrBuf *buffer, Error *) override { buffer->Set(form.data(), (p4size_t)form.size()); }

    void OutputStat(StrDict *values) override {
        contained([&] { stat(values); });
    }
    void OutputInfo(char level, const char *data) override {
        contained([&] { info(level, data); });
    }

    void HandleError(Error *error) override {
        contained([&] { message(error); });
    }
    void Message(Error *error) override {
        if (error->IsInfo()) {
            StrBuf text;
            error->Fmt(&text, EF_PLAIN);
            OutputInfo((char)('0' + error->GetGeneric()), text.Text());
        } else HandleError(error);
    }
    void OutputError(const char *text) override {
        contained([&] { message(3, 0, {}, text, std::strlen(text)); });
    }
    void OutputText(const char *data, int length) override {
        contained([&] { payload(P4X_TEXT, data, length); });
    }
    void OutputBinary(const char *data, int length) override {
        contained([&] { payload(P4X_BINARY, data, length); });
    }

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
        const int n = flush() ? sink.prompt(P4X_PROMPT_TEXT, msg.Text(), msg.Length(), secret, answer, sizeof(answer)) : -1;
        if (n >= 0 && (size_t)n < sizeof(answer)) response.Set(answer, (p4size_t)n);
        else refuse(e);
        wipe(answer, sizeof(answer));
    }
    void Prompt(const StrPtr &msg, StrBuf &response, int secret, int, Error *e) override {
        Prompt(msg, response, secret, e);
    }
    // The defaults of these three print to stdout, where the session host sends
    // its frames, and the first runs P4DIFF, which can wait for a user.
    void Diff(FileSys *from, FileSys *to, int page, char *flags, Error *e) override {
        Diff(from, to, nullptr, page, flags, e);
    }
    void Diff(FileSys *from, FileSys *to, FileSys *into, int, char *flags, Error *e) override {
        static const char differ[] = "(... files differ ...)\n";
        const DiffFlags style(flags ? flags : "");
        if (!from->IsTextual() || !to->IsTextual()) {
            if (!from->Compare(to, e) || e->Test()) return;
            if (!into) {
                OutputText(differ, sizeof(differ) - 1);
                return;
            }
            into->Open(FOM_WRITE, e);
            if (!e->Test()) into->Write(differ, sizeof(differ) - 1, e);
            into->Close(e);
            return;
        }
        if (into) return diffTo(into, from, to, style, e);
#if defined(_WIN32)
        // P4API ends a hunk's header as stock p4 does here only in a file that it opens itself. The
        // temporary folder belongs to the user, and so does the file.
        std::unique_ptr<FileSys> named(FileSys::CreateGlobalTemp(FST_BINARY));
        diffTo(named.get(), from, to, style, e);
        if (e->Test()) return;
        std::vector<char> chunk(kBatch);
        named->Open(FOM_READ, e);
        while (!e->Test() && live()) {
            const int size = named->Read(chunk.data(), (int)chunk.size(), e);
            if (size <= 0) break;
            OutputText(chunk.data(), size);
        }
        named->Close(e);
#else
        // Without a name, and for this user only: the diff can hold what others may not read.
        std::unique_ptr<FILE, int (*)(FILE *)> file(std::tmpfile(), std::fclose);
        if (!file) {
            e->Set(E_FAILED, "rip4: could not create a temporary file for the diff");
            return;
        }
        {
            ::Diff diff;
            diff.SetInput(from, to, style, e);
            if (e->Test()) return;
            diff.SetOutput(file.get());
            diff.DiffWithFlags(style);
        }
        if (std::fflush(file.get()) != 0 || std::ferror(file.get()) != 0) {
            e->Set(E_FAILED, "rip4: could not write the diff to a temporary file");
            return;
        }
        std::rewind(file.get());
        std::vector<char> chunk(kBatch);
        while (live()) {
            const size_t size = std::fread(chunk.data(), 1, chunk.size(), file.get());
            if (size == 0) break;
            OutputText(chunk.data(), (int)size);
        }
        if (std::ferror(file.get()) != 0) e->Set(E_FAILED, "rip4: could not read the diff back");
#endif
    }
    void ErrorPause(char *text, Error *) override { OutputError(text); }
    void Help(const char *const *lines) override {
        for (; *lines; lines++) OutputInfo('0', *lines);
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
        const int n = flush() ? sink.prompt(P4X_PROMPT_MERGE, request.data(), request.size(), 0, answer, sizeof(answer)) : -1;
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
        contained([&] {
            Guard hold(lock);
            if (!unit || !owner() || !begin(P4X_PROGRESS)) return;
            u32(unit);
            u64(done);
            u64(total);
            u32(finished ? 1 : 0);
            bytes(description.data(), description.size());
            flush();
        });
    }

  private:
    static void diffTo(FileSys *into, FileSys *from, FileSys *to, const DiffFlags &style, Error *e) {
        ::Diff diff;
        diff.SetInput(from, to, style, e);
        if (!e->Test()) diff.SetOutput(into->Name(), e);
        if (!e->Test()) diff.DiffWithFlags(style);
        diff.CloseOutput(e);
    }
    using Guard = std::lock_guard<std::recursive_mutex>;
    // P4API calls this class on threads of its own, where an exception would end the
    // process, and one that unwinds P4API on the owning thread would destroy this
    // object under them. So an exception ends the command, and goes no further.
    template <typename Body> void contained(Body body) noexcept {
        try {
            body();
        } catch (...) {
            Guard hold(lock);
            failed = stopped = true;
        }
    }
    std::recursive_mutex lock;
    std::string out;
    std::string form;
    StreamingSink &sink;
    const volatile int32_t *cancel;
    bool progressEnabled;
    bool stopped = false;
    bool oversize = false;
    bool backlog = false;
    bool failed = false;
    bool urlRejected = false;
    bool mergeManual = false;
    std::string resolving; // clientFile of the last tagged record
    bool first = true;
    Clock::time_point last;
    const std::thread::id ownerThread;
    size_t recordAt = 0;
    bool owner() const { return std::this_thread::get_id() == ownerThread; }
    bool sends() const { return owner() || sink.anyThread(); }
    bool begin(int kind) {
        if (!live()) return false;
        // The owner first sends what such threads left, so that its record fits.
        if (sends() && out.size() >= kBatch && !flush()) return false;
        // Bound what threads that cannot flush may buffer.
        if (!sends() && out.size() >= kMaxBatch - kBatch) {
            backlog = stopped = true;
            return false;
        }
        recordAt = out.size();
        out.push_back((char)kind);
        return true;
    }
    void emit() {
        if (first || out.size() >= kBatch || Clock::now() - last >= kFlushAfter) flush();
    }
    void stat(StrDict *values) {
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
    void info(char level, const char *data) {
        Guard hold(lock);
        if (!begin(P4X_INFO)) return;
        u32((uint32_t)(level >= '0' && level <= '9' ? level - '0' : 0));
        bytes(data, std::strlen(data));
        emit();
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
        // The record fits by itself, but not behind others that could not be flushed.
        if (out.size() + 4 + length > kMaxBatch) {
            backlog = stopped = true;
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
        if (!cancelled && requested(cancel)) cancelled = true;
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

// A cancellation word that the shim owns. The readers take the same plain 32-bit
// word as p4x_run, whose word belongs to the caller.
class CancelWord {
  public:
    void set() { value.store(1, std::memory_order_release); }
    bool isSet() const { return value.load(std::memory_order_acquire) != 0; }
    const volatile int32_t *word() const { return reinterpret_cast<const volatile int32_t *>(&value); }

  private:
    static_assert(sizeof(std::atomic<int32_t>) == sizeof(int32_t), "the cancel word must be a plain int32_t");
    static_assert(std::atomic<int32_t>::is_always_lock_free, "the cancel word must be lock-free");
    std::atomic<int32_t> value{0};
};

// std::thread with a stack like the threads P4API normally runs on: secondary
// threads get 512 KiB on macOS and less on musl, against 8 MiB for a main thread.
class NativeThread {
  public:
    NativeThread() = default;
    NativeThread(const NativeThread &) = delete;
    NativeThread &operator=(const NativeThread &) = delete;
    ~NativeThread() { join(); }

    template <typename Body> bool start(Body body) {
        std::unique_ptr<Call> call(new CallOf<Body>(std::move(body)));
#if defined(_WIN32)
        handle = reinterpret_cast<HANDLE>(
            _beginthreadex(nullptr, (unsigned)kStack, enter, call.get(), STACK_SIZE_PARAM_IS_A_RESERVATION, nullptr));
        running = handle != nullptr;
#else
        pthread_attr_t attributes;
        if (pthread_attr_init(&attributes) != 0) return false;
        running = pthread_attr_setstacksize(&attributes, kStack) == 0 &&
                  pthread_create(&handle, &attributes, enter, call.get()) == 0;
        pthread_attr_destroy(&attributes);
#endif
        if (running) call.release(); // the thread owns it now
        return running;
    }
    void join() {
        if (!running) return;
        running = false;
#if defined(_WIN32)
        WaitForSingleObject(handle, INFINITE);
        CloseHandle(handle);
#else
        pthread_join(handle, nullptr);
#endif
    }

  private:
    static constexpr size_t kStack = 8 * 1024 * 1024;
    struct Call {
        virtual ~Call() = default;
        virtual void run() = 0;
    };
    template <typename Body> struct CallOf final : Call {
        explicit CallOf(Body body) : body(std::move(body)) {}
        void run() override { body(); }
        Body body;
    };
#if defined(_WIN32)
    static unsigned __stdcall enter(void *call) {
        std::unique_ptr<Call>(static_cast<Call *>(call))->run();
        return 0;
    }
    HANDLE handle = nullptr;
#else
    static void *enter(void *call) {
        std::unique_ptr<Call>(static_cast<Call *>(call))->run();
        return nullptr;
    }
    pthread_t handle{};
#endif
    bool running = false;
};

// p4x_exec_*: a bounded queue between the thread that runs the command (the
// producer) and the one that polls (the consumer).
class PullSink final : public StreamingSink {
  public:
    explicit PullSink(const CancelWord &cancel) : cancel(cancel) {}
    ~PullSink() override { wipe(answer, sizeof(answer)); }

    // Producer side.
    bool output(std::string &bytes) override {
        return push({P4X_EVENT_OUTPUT, 0, std::move(bytes)});
    }
    bool anyThread() const override { return true; }
    int prompt(int kind, const char *text, size_t length, int noEcho, char *into, size_t capacity) override {
        const bool merge = kind == P4X_PROMPT_MERGE;
        {
            std::lock_guard<std::mutex> hold(lock);
            answerState = Answer::Idle;
            answerLimit = capacity < sizeof(answer) ? capacity : sizeof(answer);
        }
        if (!push({merge ? P4X_EVENT_MERGE : P4X_EVENT_PROMPT, noEcho ? 1u : 0u, std::string(text, length)})) return -1;
        std::unique_lock<std::mutex> hold(lock);
        produce.wait(hold, [&] { return answerState == Answer::Given || cancel.isSet(); });
        const int given = answerState == Answer::Given && !cancel.isSet() ? answerLength : -1;
        if (given > 0) std::memcpy(into, answer, (size_t)given);
        wipe(answer, sizeof(answer));
        answerState = Answer::Idle;
        return given;
    }
    void finish(int code) {
        std::lock_guard<std::mutex> hold(lock);
        done = true;
        status = code;
        consume.notify_all();
    }

    // Consumer side.
    int poll(uint32_t timeout, uint8_t *buffer, size_t capacity, uint8_t *meta) {
        std::unique_lock<std::mutex> hold(lock);
        consume.wait_for(hold, std::chrono::milliseconds(timeout), [&] { return done || !events.empty(); });
        if (events.empty()) {
            describe(meta, 0, done ? (uint32_t)status : 0);
            return done ? P4X_EVENT_DONE : P4X_EVENT_NONE;
        }
        Event &event = events.front();
        describe(meta, (uint32_t)event.bytes.size(), event.detail);
        if (event.bytes.size() > capacity) return P4X_EVENT_BUFFER_TOO_SMALL;
        if (!event.bytes.empty()) std::memcpy(buffer, event.bytes.data(), event.bytes.size());
        const int kind = event.kind;
        events.pop_front();
        if (kind != P4X_EVENT_OUTPUT) answerState = Answer::Waiting;
        produce.notify_all();
        return kind;
    }
    int reply(const uint8_t *bytes, int32_t length) {
        std::lock_guard<std::mutex> hold(lock);
        if (answerState != Answer::Waiting) return -1;
        if (length > 0 && (!bytes || (size_t)length >= answerLimit)) return -1;
        if (length > 0) std::memcpy(answer, bytes, (size_t)length);
        answerLength = length < 0 ? -1 : length;
        answerState = Answer::Given;
        produce.notify_all();
        return 0;
    }
    // Call after the cancel word is set. Taking the lock closes the gap between a
    // waiter's check of the word and its wait.
    void cancelled() {
        std::lock_guard<std::mutex> hold(lock);
        events.clear();
        produce.notify_all();
    }

  private:
    struct Event {
        int kind;
        uint32_t detail;
        std::string bytes;
    };
    enum class Answer { Idle, Waiting, Given };
    static constexpr size_t kQueue = 2;

    bool push(Event event) {
        std::unique_lock<std::mutex> hold(lock);
        produce.wait(hold, [&] { return events.size() < kQueue || cancel.isSet(); });
        if (cancel.isSet()) return false;
        events.push_back(std::move(event));
        consume.notify_all();
        return true;
    }
    static void describe(uint8_t *meta, uint32_t length, uint32_t detail) {
        for (unsigned i = 0; i < 4; ++i) {
            meta[i] = (uint8_t)(length >> (8 * i));
            meta[4 + i] = (uint8_t)(detail >> (8 * i));
        }
    }

    const CancelWord &cancel;
    std::mutex lock;
    std::condition_variable produce, consume;
    std::deque<Event> events;
    bool done = false;
    int status = P4X_RUN_COMPLETE;
    Answer answerState = Answer::Idle;
    size_t answerLimit = 0;
    int answerLength = -1;
    char answer[4096] = {};
};

}  // namespace

struct p4x_conn {
    ClientApi api;
    bool busy = false; // an exec is unfinished; owner thread only
};

struct p4x_connecting {
    std::string settings;
    CancelWord cancel;
    std::mutex lock;
    std::condition_variable changed;
    bool ready = false;
    p4x_conn *conn = nullptr;
    char error[512] = {};
    NativeThread thread; // last: joined before the rest is destroyed
};

struct p4x_exec {
    p4x_exec() : sink(cancel) {}
    p4x_conn *conn = nullptr;
    std::string command, args, input;
    bool hasInput = false, progress = false;
    int status = P4X_RUN_COMPLETE;
    CancelWord cancel;
    PullSink sink;
    NativeThread thread; // last: joined before the rest is destroyed
};

static int runUnguarded(p4x_conn *conn, const char *command, const char *args, size_t args_len, const char *input,
                      size_t input_len, const volatile int32_t *cancel, StreamingSink &sink, bool progress) {
    std::vector<std::string> words = entries(args, args_len);
    std::vector<char *> argv;
    for (std::string &word : words) argv.push_back(word.data());
    StreamingUser ui(input, input_len, cancel, sink, progress);
    if (std::strcmp(command, "resolve") == 0) ui.enableManualMerge();
    conn->api.SetBreak(&ui);
    conn->api.SetArgv((int)argv.size(), argv.data());
    conn->api.Run(command, &ui);
    conn->api.SetBreak(nullptr);
    if (ui.hasFailed()) return P4X_RUN_DISCONNECTED;
    if (ui.oversized()) return P4X_RUN_OVERSIZE;
    if (ui.backlogged()) return P4X_RUN_BACKLOG;
    if (ui.rejectedUrl()) return P4X_RUN_STOPPED;
    if (!ui.flush()) return P4X_RUN_CANCELLED;
    return conn->api.Dropped() ? P4X_RUN_DISCONNECTED : P4X_RUN_COMPLETE;
}

static int runCommand(p4x_conn *conn, const char *command, const char *args, size_t args_len, const char *input,
                      size_t input_len, const volatile int32_t *cancel, StreamingSink &sink, bool progress) noexcept {
    try {
        return runUnguarded(conn, command, args, args_len, input, input_len, cancel, sink, progress);
    } catch (...) {
        // P4API was left in the middle of a command, so the connection cannot be used again.
        conn->api.SetBreak(nullptr);
        return P4X_RUN_DISCONNECTED;
    }
}

static p4x_conn *openConnection(const char *settings, size_t settings_len, const volatile int32_t *cancel, char *err,
                                size_t err_len) {
    std::call_once(tlsTimeout, [] {
        if (!p4tunable.IsSet("ssl.client.timeout")) p4tunable.Set("ssl.client.timeout=10");
    });
    std::unique_ptr<p4x_conn> conn(new p4x_conn());
    std::string prog = "rip4", version = "0";
    for (const std::string &entry : entries(settings, settings_len)) {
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
        return nullptr;
    }
    // Per the public header, SetProg must follow Init.
    conn->api.SetProg(prog.c_str());
    conn->api.SetVersion(version.c_str());
    return conn.release();
}

extern "C" {

uint32_t p4x_abi_version(void) { return P4X_ABI_VERSION; }

p4x_conn *p4x_connect(const char *settings, size_t settings_len, const volatile int32_t *cancel, char *err,
                      size_t err_len) {
    try {
        return openConnection(settings, settings_len, cancel, err, err_len);
    } catch (...) {
        fail(err, err_len, "rip4: out of memory while connecting");
        return nullptr;
    }
}

void p4x_set_client(p4x_conn *conn, const char *client) {
    guarded(0, [&] {
        if (conn) conn->api.SetClient(client);
        return 0;
    });
}
void p4x_set_cwd(p4x_conn *conn, const char *cwd) {
    guarded(0, [&] {
        if (conn) conn->api.SetCwd(cwd);
        return 0;
    });
}

int p4x_run(p4x_conn *conn, const char *command, const char *args, size_t args_len,
            const char *input, size_t input_len, const volatile int32_t *cancel,
            p4x_output output, p4x_prompt prompt, int progress) {
    CallbackSink sink(output, prompt);
    return runCommand(conn, command, args, args_len, input, input_len, cancel, sink, progress != 0);
}

p4x_connecting *p4x_connect_start(const char *settings, size_t settings_len) {
    if (!settings || !settings_len) return nullptr;
    return guarded<p4x_connecting *>(nullptr, [&]() -> p4x_connecting * {
        std::unique_ptr<p4x_connecting> made(new p4x_connecting());
        p4x_connecting *self = made.get();
        self->settings.assign(settings, settings_len);
        const bool started = self->thread.start([self] {
            p4x_conn *conn = p4x_connect(self->settings.data(), self->settings.size(), self->cancel.word(), self->error,
                                         sizeof(self->error));
            std::lock_guard<std::mutex> hold(self->lock);
            self->conn = conn;
            self->ready = true;
            self->changed.notify_all();
        });
        return started ? made.release() : nullptr;
    });
}

int p4x_connect_poll(p4x_connecting *self, uint32_t timeout_ms) {
    if (!self) return P4X_CONNECT_INVALID;
    return guarded<int>(P4X_CONNECT_INVALID, [&]() -> int {
        std::unique_lock<std::mutex> hold(self->lock);
        const bool ready =
            self->changed.wait_for(hold, std::chrono::milliseconds(timeout_ms), [&] { return self->ready; });
        return ready ? P4X_CONNECT_READY : P4X_CONNECT_PENDING;
    });
}

void p4x_connect_cancel(p4x_connecting *self) {
    if (self) self->cancel.set();
}

p4x_conn *p4x_connect_finish(p4x_connecting *self, char *err, size_t err_len) {
    if (!self) return nullptr;
    self->thread.join();
    p4x_conn *conn = self->conn;
    if (!conn) fail(err, err_len, self->error);
    delete self;
    return conn;
}

p4x_exec *p4x_exec_start(p4x_conn *conn, const char *command, const char *args, size_t args_len, const char *input,
                         size_t input_len, int progress) {
    if (!conn || conn->busy || !command) return nullptr;
    return guarded<p4x_exec *>(nullptr, [&]() -> p4x_exec * {
        std::unique_ptr<p4x_exec> made(new p4x_exec());
        p4x_exec *self = made.get();
        self->conn = conn;
        self->command = command;
        if (args && args_len) self->args.assign(args, args_len);
        self->hasInput = input && input_len;
        if (self->hasInput) self->input.assign(input, input_len);
        self->progress = progress != 0;
        // StreamingUser takes the thread that makes it as the command's owner.
        const bool started = self->thread.start([self] {
            self->status = runCommand(self->conn, self->command.c_str(), self->args.data(), self->args.size(),
                                      self->hasInput ? self->input.data() : nullptr, self->input.size(),
                                      self->cancel.word(), self->sink, self->progress);
            self->sink.finish(self->status);
        });
        if (!started) return nullptr;
        conn->busy = true;
        return made.release();
    });
}

int p4x_exec_poll(p4x_exec *self, uint32_t timeout_ms, uint8_t *buffer, size_t capacity, uint8_t *meta) {
    if (!self || !meta) return P4X_EVENT_INVALID;
    return guarded<int>(P4X_EVENT_INVALID, [&] { return self->sink.poll(timeout_ms, buffer, buffer ? capacity : 0, meta); });
}

int p4x_exec_answer(p4x_exec *self, const uint8_t *answer, int32_t length) {
    return self ? guarded(-1, [&] { return self->sink.reply(answer, length); }) : -1;
}

void p4x_exec_cancel(p4x_exec *self) {
    if (!self) return;
    self->cancel.set();
    self->sink.cancelled();
}

int p4x_exec_finish(p4x_exec *self) {
    if (!self) return P4X_EVENT_INVALID;
    // After the command ended this changes nothing: its status is already set.
    p4x_exec_cancel(self);
    self->thread.join();
    const int status = self->status;
    self->conn->busy = false;
    delete self;
    return status;
}

int p4x_disconnect(p4x_conn *conn) {
    if (!conn) return 0;
    std::unique_ptr<p4x_conn> owned(conn);
    return guarded(1, [&]() -> int {
        Error error;
        owned->api.Final(&error);
        return error.Test();
    });
}

}  // extern "C"
