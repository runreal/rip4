/*
 * rip4 native shim: a small C ABI over the public Perforce P4API (C++).
 *
 * P4API is consumed through C++ subclassing (ClientUser), which no FFI can call
 * directly. This shim exposes a connection handle and one blocking p4x_run
 * per command, which streams encoded output records through a caller-supplied
 * callback (with a cancellation flag and a prompt callback for input), so the
 * same C ABI serves node:ffi, N-API and other FFI callers.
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

#define P4X_ABI_VERSION 6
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
};

/* Commands and packed args are NUL-terminated byte strings; input has an
 * explicit byte length. `cancel` points at an aligned 32-bit word owned by the
 * caller (it may be NULL); any other thread may set it to non-zero at any time
 * to request cancellation, and the shim reads it without calling back into the
 * caller. Returns one of the P4X_RUN_* codes. */
P4X_API int p4x_run(p4x_conn *conn, const char *command, const char *args, size_t args_len,
                    const char *input, size_t input_len, const volatile int32_t *cancel,
                    p4x_output output, p4x_prompt prompt, int progress);

/* Closes the connection. Returns 0 on a clean close. */
P4X_API int p4x_disconnect(p4x_conn *conn);

#ifdef __cplusplus
}
#endif
#endif
