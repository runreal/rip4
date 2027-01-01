/*
 * rip4 native shim: a small C ABI over the public Perforce P4API (C++).
 *
 * P4API is consumed through C++ subclassing (ClientUser), which no FFI can call
 * directly. This shim exposes a connection handle and two ways to run a command
 * on it, with the same encoded output records:
 *   - p4x_run blocks and streams through caller-supplied callbacks;
 *   - p4x_exec_* runs the command on a thread of the shim and is polled, so an
 *     FFI without callbacks or raw pointers (ffi-rs) can use it.
 * p4x_connect_* is the polled form of p4x_connect in the same way.
 *
 * Written against the public P4API headers only. No vendor implementation or
 * sample source is copied here.
 */
#ifndef RIP4_P4X_H
#define RIP4_P4X_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define P4X_ABI_VERSION 8
#if defined(_WIN32)
#define P4X_API __declspec(dllexport)
#else
#define P4X_API __attribute__((visibility("default")))
#endif

typedef struct p4x_conn p4x_conn;

/* Output record kinds in the result buffer. */
enum { P4X_STAT = 1, P4X_INFO = 2, P4X_MESSAGE = 3, P4X_TEXT = 4, P4X_BINARY = 5, P4X_PROGRESS = 6 };

/*
 * Result buffer layout (little-endian u32 lengths, no padding), repeated:
 *   u8 kind
 *   STAT:    u32 nfields, then nfields x (u32 klen, key, u32 vlen, value)
 *   INFO:    u32 level, u32 len, text
 *   MESSAGE: u32 severity, u32 generic, u32 nids, nids x u32 id (the unique
 *            code of each part, in Error::GetId order; 0 parts = unavailable),
 *            u32 len, text
 *   PROGRESS: u32 unit (1 files, 2 bytes), u64 done, u64 total (0 unknown),
 *             u32 finished, u32 description length, description
 *   TEXT/BINARY: u32 len, bytes
 *
 * One buffer never exceeds 16 MiB. A buffer is delivered on the first record,
 * when about 64 KiB have accumulated, when 50 ms have passed since the last
 * delivery (checked on each record and on the keep-alive poll), before a
 * prompt, on every progress record, and at the end of the command. One record
 * may not exceed 16 MiB minus 64 KiB; a larger one ends the command with
 * P4X_RUN_OVERSIZE. TEXT and BINARY content is split into 64 KiB records.
 */

P4X_API uint32_t p4x_abi_version(void);

/* Settings are NUL-separated "key=value" entries (settings_len bytes total).
 * Keys: port user client cwd host charset tickets trust enviro prog version.
 * `cancel` is a cancellation word as for p4x_run (it may be NULL); setting it
 * stops a connect that waits on the server. A server that accepts and does not
 * answer fails the connect after 10 seconds (TLS: the ssl.client.timeout
 * tunable, set to 10 unless already set).
 * Returns NULL on failure with a NUL-terminated message in err. */
P4X_API p4x_conn *p4x_connect(const char *settings, size_t settings_len, const volatile int32_t *cancel,
                              char *err, size_t err_len);

/* Rebinds an open connection (fast workspace switch on one TCP session). */
P4X_API void p4x_set_client(p4x_conn *conn, const char *client);
P4X_API void p4x_set_cwd(p4x_conn *conn, const char *cwd);

/* Prompt kinds.
 *   TEXT:  a server or library prompt (password, MFA code, confirmation). The
 *          text is the prompt; no_echo says whether the answer is secret.
 *   MERGE: a manual three-way text merge during `resolve`. The text is four
 *          LF-separated local file names: base, yours, theirs, result. The
 *          answer "accept" takes the edited result file; anything else, or a
 *          refusal, skips the file. Never sent for any other command. */
enum { P4X_PROMPT_TEXT = 0, P4X_PROMPT_MERGE = 1 };

/* All callbacks run synchronously on the caller's thread in p4x_run.
 * Output bytes are borrowed only until callback return. Callbacks must not
 * reenter the connection; output returns 0 to request cancellation.
 * Prompt receives a caller-owned writable response buffer and returns its
 * byte length (excluding NUL), or -1 to refuse. No callback or pointer is
 * retained after p4x_run returns. Each connection has a single thread owner.
 */
typedef int (*p4x_output)(const uint8_t *bytes, size_t len);
typedef int (*p4x_prompt)(int kind, const char *text, size_t len, int no_echo, char *answer,
                          size_t capacity);

/* p4x_run return codes. */
enum {
    P4X_RUN_COMPLETE = 0,
    P4X_RUN_DISCONNECTED = 1,
    P4X_RUN_CANCELLED = 2,
    P4X_RUN_OVERSIZE = 3, /* one output record exceeded the bound; the command was stopped */
    P4X_RUN_STOPPED = 4,  /* shim stopped the command after flushing its error; connection dropped */
    P4X_RUN_BACKLOG = 5,  /* p4x_run only: P4API's transfer threads, which cannot use the callbacks,
                             left more than 16 MiB of output waiting; the command was stopped */
};

/* Commands and packed args are NUL-terminated byte strings; input has an
 * explicit byte length. `cancel` points at an aligned 32-bit word owned by the
 * caller (it may be NULL); any other thread may set it to non-zero at any time
 * to request cancellation, and the shim reads it without calling back into the
 * caller. Returns one of the P4X_RUN_* codes. */
P4X_API int p4x_run(p4x_conn *conn, const char *command, const char *args, size_t args_len,
                    const char *input, size_t input_len, const volatile int32_t *cancel,
                    p4x_output output, p4x_prompt prompt, int progress);

/*
 * Polled API. No callback and no pointer into caller memory outlives the call it
 * was passed to: every buffer is copied or filled before the function returns.
 *
 * A p4x_connecting or p4x_exec handle, and its connection, has one owner thread
 * at a time. Every function here accepts a NULL handle and does nothing (start
 * returns NULL, poll returns the _INVALID code). ffi-rs caches each symbol on
 * its first call without a lock, so its caller uses that to resolve them all on
 * one thread first.
 */
typedef struct p4x_connecting p4x_connecting;
typedef struct p4x_exec p4x_exec;

/* Starts connecting on a thread of the shim. Settings as for p4x_connect; they
 * must not be empty. Returns NULL if they are, or if no thread could start. */
P4X_API p4x_connecting *p4x_connect_start(const char *settings, size_t settings_len);

/* p4x_connect_poll return codes. */
enum { P4X_CONNECT_INVALID = -1, P4X_CONNECT_PENDING = 0, P4X_CONNECT_READY = 1 };

/* Waits up to timeout_ms for the connect to end, in success or failure. */
P4X_API int p4x_connect_poll(p4x_connecting *connecting, uint32_t timeout_ms);

/* Asks the connect to stop. Poll still reports READY only once it has: P4API
 * does not poll for cancellation during the TCP connect itself. */
P4X_API void p4x_connect_cancel(p4x_connecting *connecting);

/* Frees the handle, first waiting for a connect that is still pending. Returns
 * the connection, or NULL with a NUL-terminated message in err. */
P4X_API p4x_conn *p4x_connect_finish(p4x_connecting *connecting, char *err, size_t err_len);

/* Starts a command on a thread of the shim. Arguments as for p4x_run. Returns
 * NULL if no thread could start or the connection still has an unfinished exec.
 * Until p4x_exec_finish, the connection must not be used for anything else. */
P4X_API p4x_exec *p4x_exec_start(p4x_conn *conn, const char *command, const char *args, size_t args_len,
                                 const char *input, size_t input_len, int progress);

/* p4x_exec_poll return codes. */
enum {
    P4X_EVENT_INVALID = -1,
    P4X_EVENT_NONE = 0,   /* nothing within timeout_ms */
    P4X_EVENT_OUTPUT = 1, /* bytes: one result buffer, laid out as above */
    P4X_EVENT_PROMPT = 2, /* bytes: a P4X_PROMPT_TEXT prompt; detail: no_echo */
    P4X_EVENT_MERGE = 3,  /* bytes: a P4X_PROMPT_MERGE prompt */
    P4X_EVENT_DONE = 4,   /* no more events; detail: the P4X_RUN_* code */
    P4X_EVENT_BUFFER_TOO_SMALL = 5, /* the event is kept; poll again with `length` bytes */
};

/* Size of the `meta` block: u32 length, u32 detail (little-endian). */
#define P4X_EVENT_META 8

/* Waits up to timeout_ms for the next event and copies its bytes to `buffer`.
 * At most two events are queued; the command waits while they are not taken,
 * which is the backpressure on the server. After PROMPT or MERGE the command
 * waits for p4x_exec_answer or p4x_exec_cancel. */
P4X_API int p4x_exec_poll(p4x_exec *exec, uint32_t timeout_ms, uint8_t *buffer, size_t capacity,
                          uint8_t *meta);

/* Answers the outstanding prompt; a negative length refuses it. The shim wipes
 * its copy of the answer; the caller wipes its own. Returns 0, or -1 if no prompt
 * is waiting or the answer is too long (4095 bytes; 15 for a merge). */
P4X_API int p4x_exec_answer(p4x_exec *exec, const uint8_t *answer, int32_t length);

/* Asks the command to stop and drops the events not yet taken. */
P4X_API void p4x_exec_cancel(p4x_exec *exec);

/* Frees the handle and returns the P4X_RUN_* code (P4X_EVENT_INVALID for NULL).
 * A command that is still running is cancelled and waited for. */
P4X_API int p4x_exec_finish(p4x_exec *exec);

/* Closes the connection. Returns 0 on a clean close. */
P4X_API int p4x_disconnect(p4x_conn *conn);

#ifdef __cplusplus
}
#endif
#endif
