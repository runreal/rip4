import { useEffect, useRef, useState } from "react";
import "./swarm.css";

type Review = {
  id: number;
  author: string;
  description: string;
  state: string;
  participants: readonly string[];
  versions: readonly { number: number; change: number; pending: boolean }[];
  votes?: readonly { user: string; value: number; stale: boolean }[];
};
type Thread = {
  id: number;
  user: string;
  body: string;
  taskState: string;
  parent?: number;
  file?: string;
  line?: number;
  side?: "old" | "new";
  outdated?: boolean;
  canResolve?: boolean;
  unverified?: boolean;
};
type Anchor = { id: string; label: string };
export interface SwarmReply {
  notice?: string;
  gaps?: readonly string[];
  reviews?: readonly Review[];
  review?: Review;
  comments?: readonly Thread[];
  version?: number;
  files?: readonly Anchor[];
  notes?: readonly Anchor[];
  /** From `choose-ca`: a handle for the chosen certificate file, never its path. */
  ca?: string;
}
type Filter = "mine" | "reviewing" | "all";
export interface SwarmFeed {
  target:
    | { kind: "list"; filter: Filter; state?: string }
    | { kind: "review"; id: number; version: number };
  reply: SwarmReply;
  serial: number;
}
type Transition = "approved" | "rejected" | "needsRevision" | "needsReview";
const states = {
  needsReview: "Needs review",
  needsRevision: "Needs revision",
  approved: "Approved",
  rejected: "Rejected",
} as const;
const describe = (value: Review) => value.description?.split("\n", 1)[0] || `Review #${value.id}`;
const explain = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function SwarmPanel({
  enabled,
  suggestion,
  status,
  diffLine,
  call,
  warning,
  feed,
  url: approved,
  privateCa,
}: {
  enabled: boolean;
  /** While enabled: the approved base URL and whether a private CA is trusted for it. */
  url?: string | undefined;
  privateCa?: boolean | undefined;
  suggestion?: string | undefined;
  status?: string | undefined;
  warning?: string | undefined;
  feed?: SwarmFeed | undefined;
  diffLine?: { file: string; side: "old" | "new"; line: number } | undefined;
  call(action: string, data?: Record<string, unknown>): Promise<SwarmReply>;
}) {
  const [url, setUrl] = useState("");
  /** The private CA chosen in main's native dialog, as a handle. */
  const [ca, setCa] = useState<string>();
  /** Changing the settings of an enabled connection. */
  const [editing, setEditing] = useState(false);
  const [filter, setFilter] = useState<Filter>("reviewing");
  const [state, setState] = useState("");
  const [reviews, setReviews] = useState<readonly Review[]>([]);
  const [listGaps, setListGaps] = useState<readonly string[]>([]);
  const [selected, setSelected] = useState<SwarmReply>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [change, setChange] = useState("");
  const [reviewers, setReviewers] = useState("");
  const [body, setBody] = useState("");
  const [anchor, setAnchor] = useState("");
  const [line, setLine] = useState("");
  const [side, setSide] = useState<"old" | "new">("new");
  const [replyTo, setReplyTo] = useState<number>();
  const [reply, setReply] = useState("");
  const [note, setNote] = useState("");
  const [confirmation, setConfirmation] = useState<{
    label: string;
    action: string;
    data: Record<string, unknown>;
  }>();
  const generation = useRef(0);
  const inFlight = useRef(false);
  const callRef = useRef(call);
  callRef.current = call;
  const run = async (
    action: string,
    data?: Record<string, unknown>,
    success?: (reply: SwarmReply) => void,
  ) => {
    if (inFlight.current) return;
    const epoch = generation.current;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await callRef.current(action, data);
      if (generation.current !== epoch) return;
      if (result.notice) setMessage(result.notice);
      success?.(result);
      return result;
    } catch (error) {
      if (generation.current === epoch) setError(explain(error));
    } finally {
      if (generation.current === epoch) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  };
  useEffect(() => {
    generation.current++;
    inFlight.current = false;
    setBusy(false);
    setSelected(undefined);
    setReviews([]);
    setConfirmation(undefined);
    // A configure resets and re-enables the integration: a reconfigure has ended.
    if (enabled) {
      setEditing(false);
      setCa(undefined);
    }
    if (enabled)
      void run("list", { filter, ...(state ? { state } : {}) }, (result) => {
        setReviews(result.reviews ?? []);
        setListGaps(result.gaps ?? []);
      });
    return () => {
      generation.current++;
    };
  }, [enabled]);
  const selectedId = selected?.review?.id;
  const selectedVersion = selected?.version;
  // Core owns the one background refresh (R14-7): name the target, apply its feed.
  useEffect(() => {
    if (!enabled) return;
    const target = () =>
      document.visibilityState !== "visible"
        ? {}
        : selectedId && selectedVersion
          ? { kind: "review", id: selectedId, version: selectedVersion }
          : { kind: "list", filter, ...(state ? { state } : {}) };
    const send = () => void callRef.current("watch", target()).catch(() => {});
    send();
    document.addEventListener("visibilitychange", send);
    return () => {
      document.removeEventListener("visibilitychange", send);
      void callRef.current("watch", {}).catch(() => {});
    };
  }, [enabled, filter, state, selectedId, selectedVersion]);
  useEffect(() => {
    if (!feed || inFlight.current) return;
    const { target, reply: update } = feed;
    if (target.kind === "review") {
      if (target.id === selectedId && target.version === selectedVersion)
        setSelected((before) =>
          before?.review?.id === selectedId && before?.version === selectedVersion
            ? update
            : before,
        );
    } else if (!selectedId && target.filter === filter && (target.state ?? "") === state) {
      setReviews(update.reviews ?? []);
      setListGaps(update.gaps ?? []);
    }
  }, [feed?.serial]);
  const queue = (selectedFilter = filter, selectedState = state) => {
    void run(
      "list",
      { filter: selectedFilter, ...(selectedState ? { state: selectedState } : {}) },
      (result) => {
        setReviews(result.reviews ?? []);
        setListGaps(result.gaps ?? []);
      },
    );
  };
  const show = (id: number, version?: number) => {
    void run("open", { id, ...(version !== undefined ? { version } : {}) }, (result) => {
      setSelected(result);
      setAnchor("");
      setLine("");
      setReplyTo(undefined);
      setNote("");
    });
  };
  const detail = selected?.review;
  const version = selected?.version;
  const commit = async (action: string, data: Record<string, unknown>, clear?: () => void) => {
    const result = await run(action, data, (result) => {
      clear?.();
      if (result.review) setSelected(result);
    });
    if (!result) return;
    if (action === "create") {
      // A background queue refresh must not erase the exact creation receipt.
      void callRef.current("list", { filter, ...(state ? { state } : {}) }).then(
        (update) => {
          setReviews(update.reviews ?? []);
          setListGaps(update.gaps ?? []);
        },
        () => {},
      );
    } else if (
      ["comment", "reply", "resolve", "transition", "vote", "publish"].includes(action) &&
      !result.review &&
      detail &&
      version !== undefined
    )
      show(detail.id, version);
  };
  const target = detail && version !== undefined ? { id: detail.id, version } : undefined;
  const ask = (label: string, action: string, data: Record<string, unknown>) =>
    setConfirmation({ label, action, data });
  const versionList = detail?.versions ?? [];
  const activeAnchor = selected?.files?.find((file) => file.label === diffLine?.file);
  return (
    <section className="swarm-panel" aria-label="P4 Code Review integration">
      <h2>{enabled ? "P4 Code Review" : "Configure P4 Code Review"}</h2>
      {status && !enabled && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {busy && <p role="status">Working…</p>}
      {enabled && warning && <p role="status">{warning}</p>}
      {enabled &&
        (selected ? (selected.gaps ?? []) : listGaps).map((gap) => (
          <p key={gap} role="status" className="swarm-gap">
            {gap}
          </p>
        ))}
      {enabled && !editing && approved && (
        <p role="status">
          Connected to {approved}
          {privateCa ? " · trusting a private certificate authority" : ""}{" "}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setUrl(approved);
              setCa(undefined);
              setEditing(true);
            }}
          >
            Change Code Review settings
          </button>
        </p>
      )}
      {!enabled || editing ? (
        <form
          onSubmit={(evt) => {
            evt.preventDefault();
            if (url.trim())
              ask(
                `Connect this profile to ${url.trim()}${ca ? ", trusting the private certificate authority you chose" : ""}? rip4 will ask for your Perforce password to issue a ticket valid from any host for it.`,
                "configure",
                { url: url.trim(), ...(ca ? { ca } : {}) },
              );
          }}
        >
          <p>
            Code Review is off for this connection. Connecting asks for your Perforce password to
            issue a ticket valid from any host for the HTTPS server you approve; rip4 keeps it in
            memory for this session only.
          </p>
          <button type="button" disabled={busy} onClick={() => void run("suggest", {})}>
            Check advertised URL
          </button>
          {suggestion && (
            <button type="button" onClick={() => setUrl(suggestion)}>
              Use advertised address
            </button>
          )}
          <label>
            Code Review URL
            <input
              type="url"
              required
              value={url}
              maxLength={2048}
              onChange={(evt) => setUrl(evt.target.value)}
              placeholder="https://reviews.example.com/"
            />
          </label>
          <div className="swarm-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run("choose-ca", {}, (result) => {
                  if (result.ca) setCa(result.ca);
                })
              }
            >
              {ca ? "Choose another private CA certificate…" : "Choose private CA certificate…"}
            </button>
            {ca && (
              <>
                <span role="status">Private CA certificate chosen</span>
                <button type="button" disabled={busy} onClick={() => setCa(undefined)}>
                  Use the system certificates
                </button>
              </>
            )}
          </div>
          <button disabled={busy || !url.trim()} type="submit">
            Review connection settings
          </button>
          {editing && (
            <button type="button" disabled={busy} onClick={() => setEditing(false)}>
              Keep current settings
            </button>
          )}
        </form>
      ) : (
        <fieldset className="swarm-fieldset" disabled={busy || Boolean(confirmation)}>
          <div className="swarm-actions">
            <label>
              Queue
              <select
                value={filter}
                onChange={(evt) => {
                  const f = evt.target.value as Filter;
                  setFilter(f);
                  queue(f);
                }}
              >
                <option value="reviewing">Needs my review</option>
                <option value="mine">Authored by me</option>
                <option value="all">All reviews</option>
              </select>
            </label>
            <label>
              Review state filter
              <select
                value={state}
                onChange={(evt) => {
                  setState(evt.target.value);
                  queue(filter, evt.target.value);
                }}
              >
                <option value="">Any state</option>
                {Object.entries(states).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={() => queue()}>Refresh reviews</button>
            <button onClick={() => ask("Disconnect Code Review from this profile?", "disable", {})}>
              Disable Code Review
            </button>
          </div>
          <ul className="swarm-rows" aria-label="Review queue">
            {reviews.map((review) => (
              <li key={review.id}>
                <button aria-pressed={detail?.id === review.id} onClick={() => show(review.id)}>
                  #{review.id} {describe(review)}
                </button>
                <small>
                  {review.state} · {review.author}
                  {review.participants.length > 0 &&
                    ` · Reviewers: ${review.participants.join(", ")}`}
                  {review.votes?.length
                    ? ` · Votes: ${review.votes.map((vote) => `${vote.user} ${vote.value > 0 ? "+" : ""}${vote.value}${vote.stale ? " (stale)" : ""}`).join(", ")}`
                    : null}
                </small>
              </li>
            ))}
          </ul>
          <form
            onSubmit={(evt) => {
              evt.preventDefault();
              const id = Number(change);
              if (Number.isSafeInteger(id) && id > 0)
                ask(`Request a review from existing shelf ${id}?`, "create", {
                  change: id,
                  ...(reviewers.trim() ? { reviewers: reviewers.trim() } : {}),
                });
            }}
          >
            <h3>Request review</h3>
            <label>
              Numbered shelf
              <input
                type="number"
                min="1"
                step="1"
                required
                value={change}
                onChange={(evt) => setChange(evt.target.value)}
              />
            </label>
            <label>
              Reviewers
              <input
                value={reviewers}
                maxLength={512}
                onChange={(evt) => setReviewers(evt.target.value)}
              />
            </label>
            <button type="submit">Preview review request</button>
          </form>
          {detail && (
            <div className="swarm-detail">
              <h3>
                #{detail.id} {describe(detail)}
              </h3>
              <p>
                {detail.state} · {detail.author}
              </p>
              <p className="swarm-description" aria-label="Review description">
                {detail.description || "No description"}
              </p>
              <dl className="swarm-people">
                <dt>Reviewers</dt>
                <dd>{detail.participants.join(", ") || "None"}</dd>
                <dt>Votes</dt>
                <dd>
                  {detail.votes?.length
                    ? detail.votes
                        .map(
                          (vote) =>
                            `${vote.user} ${vote.value > 0 ? "+" : ""}${vote.value}${vote.stale ? " (earlier version)" : ""}`,
                        )
                        .join(", ")
                    : "None"}
                </dd>
              </dl>
              {version !== undefined && versionList.length > 0 && (
                <label>
                  Review version
                  <select
                    value={version}
                    onChange={(evt) => show(detail.id, Number(evt.target.value))}
                  >
                    {versionList.map((entry) => (
                      <option key={entry.number} value={entry.number}>
                        Version {entry.number}
                        {entry.change !== undefined ? ` · Change ${entry.change}` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button
                onClick={() => ask("Open this review in the browser?", "web", { id: detail.id })}
              >
                Open in Code Review web UI
              </button>
              {target && (
                <>
                  <ul className="swarm-rows" aria-label="Review threads">
                    {(selected?.comments ?? []).map((entry) => (
                      <li key={entry.id}>
                        <strong>{entry.user || "Reviewer"}</strong>
                        <small>
                          {entry.parent !== undefined
                            ? `Reply to #${entry.parent}`
                            : `Thread #${entry.id}`}
                          {entry.outdated
                            ? " · Earlier version or unverified anchor"
                            : entry.unverified
                              ? " · Open the file to verify its anchor"
                              : ""}
                          {entry.file ? ` · ${entry.file}` : ""}
                          {entry.line !== undefined
                            ? ` · ${entry.side ?? ""} line ${entry.line}`
                            : ""}
                        </small>
                        <p>{entry.body}</p>
                        <div className="swarm-actions">
                          <button
                            onClick={() => {
                              setReplyTo(entry.id);
                              setReply("");
                            }}
                          >
                            Reply
                          </button>
                          {entry.canResolve && (
                            <button
                              onClick={() =>
                                void commit("resolve", {
                                  ...target,
                                  comment: entry.id,
                                  resolved: entry.taskState === "open",
                                })
                              }
                            >
                              {entry.taskState === "addressed" ? "Reopen thread" : "Resolve thread"}
                            </button>
                          )}
                        </div>
                        {replyTo === entry.id && (
                          <form
                            onSubmit={(evt) => {
                              evt.preventDefault();
                              if (reply.trim())
                                void commit(
                                  "reply",
                                  { ...target, comment: entry.parent ?? entry.id, body: reply },
                                  () => {
                                    setReply("");
                                    setReplyTo(undefined);
                                  },
                                );
                            }}
                          >
                            <label>
                              Reply body
                              <textarea
                                required
                                value={reply}
                                maxLength={2048}
                                onChange={(evt) => setReply(evt.target.value)}
                              />
                            </label>
                            <button type="submit">Post reply</button>{" "}
                            <button type="button" onClick={() => setReplyTo(undefined)}>
                              Cancel reply
                            </button>
                          </form>
                        )}
                      </li>
                    ))}
                  </ul>
                  <form
                    onSubmit={(evt) => {
                      evt.preventDefault();
                      if (
                        !body.trim() ||
                        (anchor && (!Number.isSafeInteger(Number(line)) || Number(line) <= 0))
                      )
                        return;
                      void commit(
                        "comment",
                        {
                          ...target,
                          body,
                          ...(anchor
                            ? { file: anchor, ...(line.trim() ? { side, line: Number(line) } : {}) }
                            : {}),
                        },
                        () => {
                          setBody("");
                          setAnchor("");
                          setLine("");
                        },
                      );
                    }}
                  >
                    <label>
                      Comment body
                      <textarea
                        required
                        value={body}
                        maxLength={2048}
                        onChange={(evt) => setBody(evt.target.value)}
                      />
                    </label>
                    {(selected?.files?.length ?? 0) > 0 && (
                      <label>
                        File for inline comment
                        <select value={anchor} onChange={(evt) => setAnchor(evt.target.value)}>
                          <option value="">General review comment</option>
                          {selected?.files?.map((file) => (
                            <option key={file.id} value={file.id}>
                              {file.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {anchor && (
                      <div className="swarm-actions">
                        <label>
                          Diff side
                          <select
                            value={side}
                            onChange={(evt) => setSide(evt.target.value as "old" | "new")}
                          >
                            <option value="old">Old</option>
                            <option value="new">New</option>
                          </select>
                        </label>
                        <label>
                          Diff line
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={line}
                            onChange={(evt) => setLine(evt.target.value)}
                          />
                        </label>
                      </div>
                    )}
                    {activeAnchor && diffLine && (
                      <button
                        type="button"
                        onClick={() => {
                          setAnchor(activeAnchor.id);
                          setSide(diffLine.side);
                          setLine(String(diffLine.line));
                        }}
                      >
                        Use selected diff line
                      </button>
                    )}
                    <button type="submit">Post comment</button>
                  </form>
                  <div className="swarm-actions">
                    {(["up", "down", "clear"] as const).map((value) => (
                      <button key={value} onClick={() => void commit("vote", { ...target, value })}>
                        {value === "clear" ? "Clear vote" : `Vote ${value}`}
                      </button>
                    ))}
                  </div>
                  <div className="swarm-actions">
                    {(Object.keys(states) as Transition[]).map((key) => (
                      <button
                        key={key}
                        onClick={() =>
                          ask(
                            `Set review #${detail.id} version ${version} to ${states[key]}?`,
                            "transition",
                            { ...target, state: key },
                          )
                        }
                      >
                        {states[key]}
                      </button>
                    ))}
                  </div>
                  {(selected?.notes?.length ?? 0) > 0 && (
                    <div className="swarm-actions">
                      <label>
                        Local note
                        <select value={note} onChange={(evt) => setNote(evt.target.value)}>
                          <option value="">Choose a local note</option>
                          {selected?.notes?.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        disabled={!note}
                        onClick={() =>
                          ask(
                            `Publish ${selected?.notes?.find((item) => item.id === note)?.label ?? "the selected local note"} to review #${detail.id}, version ${version}?`,
                            "publish",
                            { ...target, note },
                          )
                        }
                      >
                        Preview publishing note
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </fieldset>
      )}
      {confirmation && (
        <div
          className="swarm-confirm"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Code Review action"
        >
          <p>{confirmation.label}</p>
          <div className="swarm-actions">
            <button
              disabled={busy}
              onClick={() => {
                const plan = confirmation;
                setConfirmation(undefined);
                void commit(plan.action, plan.data, () => {
                  if (plan.action === "configure") {
                    setUrl("");
                    setCa(undefined);
                    setEditing(false);
                  }
                  if (plan.action === "create") {
                    setChange("");
                    setReviewers("");
                  }
                  if (plan.action === "publish") setNote("");
                });
              }}
            >
              Confirm
            </button>
            <button autoFocus onClick={() => setConfirmation(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
