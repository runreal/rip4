import { useEffect, useState } from "react";
import type { ConsentKind, ConsentText, Listing, Notice, PathPick } from "../shared/api.ts";
import { api, describeError, type ServerEvent } from "./bridge.ts";
import { Dialog, Toolbar } from "./ui.tsx";

interface Asked {
  id: string;
  kind: ConsentKind;
  text: ConsentText;
}
interface Picking {
  id: string;
  kind: PathPick;
  listing?: Listing;
  error?: string;
}

/**
 * What the server asks of this tab (slice 17): consents to trust a server,
 * read a local root or apply a write; path picks browsed on the server; and
 * notices. A consent defaults to declining, as the native dialogs did. It also
 * carries out what the server hands to the browser: opening a link, copying
 * text and showing a notification.
 */
export function ServerRequests() {
  const [asked, setAsked] = useState<Asked[]>([]);
  const [picking, setPicking] = useState<Picking>();
  const [notices, setNotices] = useState<Notice[]>([]);
  const [stopped, setStopped] = useState(false);

  useEffect(
    () =>
      api.events((event: ServerEvent) => {
        switch (event.type) {
          case "consent":
            setAsked((old) => [...old, { id: event.id, kind: event.kind, text: event.text }]);
            break;
          case "consent-closed":
            setAsked((old) => old.filter((item) => item.id !== event.id));
            break;
          case "pick":
            setPicking({ id: event.id, kind: event.kind });
            void browse(event.id, event.kind, "");
            break;
          case "pick-closed":
            setPicking((old) => (old?.id === event.id ? undefined : old));
            break;
          case "notice":
            setNotices((old) => [...old.slice(-3), event.notice]);
            break;
          case "open":
            if (/^https:\/\//i.test(event.url))
              window.open(event.url, "_blank", "noopener,noreferrer");
            break;
          case "copy":
            void navigator.clipboard.writeText(event.text).catch(() =>
              setNotices((old) => [
                ...old,
                {
                  title: "Copy",
                  message: "The browser did not allow copying to the clipboard.",
                  detail: "Focus this tab and try again.",
                },
              ]),
            );
            break;
          case "notify":
            if (
              document.hidden &&
              "Notification" in window &&
              Notification.permission === "granted"
            )
              new Notification(event.title, { body: event.body });
            break;
          case "stopped":
            setStopped(true);
            setAsked([]);
            setPicking(undefined);
            break;
        }
      }),
    [],
  );

  async function browse(id: string, kind: PathPick, folder: string) {
    try {
      const listing = await api.call("browse", id, folder);
      setPicking((old) => (old?.id === id ? { id, kind, listing } : old));
    } catch (error) {
      setPicking((old) => (old?.id === id ? { ...old, error: describeError(error).message } : old));
    }
  }
  async function choose(id: string, entry: string) {
    try {
      await api.call("pick", id, entry);
      setPicking((old) => (old?.id === id ? undefined : old));
    } catch (error) {
      // A refused choice leaves the pick open; a failed cancel closes it anyway.
      setPicking((old) =>
        old?.id !== id ? old : entry ? { ...old, error: describeError(error).message } : undefined,
      );
    }
  }
  function answer(id: string, accept: boolean) {
    setAsked((old) => old.filter((item) => item.id !== id));
    void api.call("consent", id, accept).catch(() => undefined);
  }

  if (stopped)
    return (
      <Dialog label="rip4 stopped">
        <h2>rip4 stopped</h2>
        <p>This page is no longer served. Start rip4 --web again to continue.</p>
      </Dialog>
    );
  const consent = asked[0];
  if (consent)
    return (
      <Dialog label={consent.text.title} onClose={() => answer(consent.id, false)}>
        <div data-consent={consent.kind}>
          <h2>{consent.text.title}</h2>
          <p>
            <strong>{consent.text.message}</strong>
          </p>
          <pre className="consent-detail">{consent.text.detail}</pre>
          <Toolbar>
            <button autoFocus onClick={() => answer(consent.id, false)}>
              {consent.kind === "local-root" ? "Decline" : "Cancel"}
            </button>
            <button className="primary" onClick={() => answer(consent.id, true)}>
              {consent.text.accept}
            </button>
          </Toolbar>
        </div>
      </Dialog>
    );
  if (picking) {
    const { id, kind, listing } = picking;
    const folders = kind === "workspace-root";
    return (
      <Dialog
        wide
        label={folders ? "Select workspace root" : "Choose the private certificate authority (PEM)"}
        onClose={() => void choose(id, "")}
      >
        <div data-pick={kind}>
          <h2>
            {folders ? "Select workspace root" : "Choose the private certificate authority (PEM)"}
          </h2>
          <p>
            <code>{listing?.path ?? "…"}</code>
          </p>
          {picking.error && <p role="alert">{picking.error}</p>}
          <ul className="pick-list">
            {listing?.parent && (
              <li>
                <button onClick={() => void browse(id, kind, listing.parent!)}>
                  ↑ Parent folder
                </button>
              </li>
            )}
            {listing?.entries.map((entry) => (
              <li key={entry.id}>
                <button
                  onClick={() =>
                    entry.folder ? void browse(id, kind, entry.id) : void choose(id, entry.id)
                  }
                >
                  {entry.folder ? `${entry.name}/` : entry.name}
                </button>
              </li>
            ))}
          </ul>
          {listing?.truncated && <small>More entries are not shown.</small>}
          <Toolbar>
            <button autoFocus onClick={() => void choose(id, "")}>
              Cancel
            </button>
            {folders && listing && (
              <button className="primary" onClick={() => void choose(id, listing.here)}>
                Choose this folder
              </button>
            )}
          </Toolbar>
        </div>
      </Dialog>
    );
  }
  const notice = notices[0];
  if (notice)
    return (
      <Dialog label={notice.title} onClose={() => setNotices((old) => old.slice(1))}>
        <h2>{notice.title}</h2>
        <p>{notice.message}</p>
        <pre className="consent-detail">{notice.detail}</pre>
        <Toolbar>
          <button autoFocus onClick={() => setNotices((old) => old.slice(1))}>
            OK
          </button>
        </Toolbar>
      </Dialog>
    );
  return null;
}
