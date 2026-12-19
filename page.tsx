"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import MathText from "./MathText";

interface Session {
  userId: string;
  token: string;
  nickname: string;
  roomId?: string;
  partnerNickname?: string;
}

interface Message {
  id: string;
  senderId: string;
  nickname: string;
  text: string;
  ts: number;
}

type Phase = "idle" | "waiting" | "chatting" | "ended";

const MAX_LENGTH = 2000;

async function api(
  path: string,
  session: Session,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "x-user-id": session.userId,
      "x-token": session.token,
      ...(init.headers ?? {}),
    },
    cache: "no-store",
  });
}

export default function Home() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [session, setSession] = useState<Session | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [partnerTyping, setPartnerTyping] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [endedReason, setEndedReason] = useState<string>("");

  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastTypingSent = useRef(0);

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);

  useEffect(scrollToBottom, [messages, partnerTyping, scrollToBottom]);

  /* ------------------------- leave / cleanup ------------------------- */

  const leaveNow = useCallback((useBeacon = false) => {
    const s = sessionRef.current;
    if (!s) return;
    const payload = JSON.stringify({
      roomId: s.roomId,
      userId: s.userId,
      token: s.token,
    });
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon(
        "/api/leave",
        new Blob([payload], { type: "application/json" }),
      );
    } else {
      void fetch("/api/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }
  }, []);

  // Tab close / navigation away: delete the chat immediately.
  useEffect(() => {
    const onPageHide = () => {
      if (phaseRef.current === "chatting" || phaseRef.current === "waiting") {
        leaveNow(true);
      }
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [leaveNow]);

  /* ------------------------------ actions ----------------------------- */

  const startChat = useCallback(async () => {
    setBusy(true);
    setError(null);
    setMessages([]);
    setPartnerTyping(false);
    setDraft("");
    try {
      const res = await fetch("/api/join", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not join");
      const next: Session = {
        userId: data.userId,
        token: data.token,
        nickname: data.nickname,
        roomId: data.roomId,
        partnerNickname: data.partnerNickname,
      };
      setSession(next);
      setPhase(data.status === "matched" ? "chatting" : "waiting");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
      setPhase("idle");
    } finally {
      setBusy(false);
    }
  }, []);

  const endChat = useCallback(
    (reason: string) => {
      leaveNow();
      setSession(null);
      setMessages([]);
      setPartnerTyping(false);
      setEndedReason(reason);
      setPhase("ended");
    },
    [leaveNow],
  );

  const skip = useCallback(async () => {
    leaveNow(); // deletes this room + messages from KV immediately
    setSession(null);
    setMessages([]);
    setPartnerTyping(false);
    await startChat();
  }, [leaveNow, startChat]);

  const cancelWaiting = useCallback(() => {
    leaveNow();
    setSession(null);
    setPhase("idle");
  }, [leaveNow]);

  /* ------------------------------ polling ----------------------------- */

  // Waiting for a partner.
  useEffect(() => {
    if (phase !== "waiting" || !session) return;
    let stopped = false;
    const poll = async () => {
      try {
        const res = await api("/api/wait", session);
        const data = await res.json();
        if (stopped) return;
        if (data.status === "matched") {
          setSession((s) =>
            s
              ? { ...s, roomId: data.roomId, partnerNickname: data.partnerNickname }
              : s,
          );
          setPhase("chatting");
        } else if (data.status === "expired") {
          setSession(null);
          setEndedReason("Your place in the queue expired. Try again.");
          setPhase("ended");
        }
      } catch {
        /* transient network error: next poll retries */
      }
    };
    void poll();
    const id = setInterval(poll, 1500);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [phase, session?.userId]); // eslint-disable-line react-hooks/exhaustive-deps

  // In a chat: poll messages; each poll doubles as a presence heartbeat.
  useEffect(() => {
    if (phase !== "chatting" || !session?.roomId) return;
    let stopped = false;
    const poll = async () => {
      const s = sessionRef.current;
      if (!s?.roomId) return;
      try {
        const last = messagesRef.current[messagesRef.current.length - 1];
        const qs = last ? `?after=${encodeURIComponent(last.id)}` : "";
        const res = await api(`/api/room/${s.roomId}${qs}`, s);
        const data = await res.json();
        if (stopped) return;
        if (data.status === "ended") {
          setSession(null);
          setMessages([]);
          setPartnerTyping(false);
          setEndedReason(
            "Your partner left, so this conversation has been deleted.",
          );
          setPhase("ended");
          return;
        }
        if (data.status === "ok") {
          if (Array.isArray(data.messages) && data.messages.length) {
            setMessages((prev) => {
              const seen = new Set(prev.map((m) => m.id));
              const fresh = (data.messages as Message[]).filter(
                (m) => !seen.has(m.id),
              );
              return fresh.length ? [...prev, ...fresh] : prev;
            });
          }
          setPartnerTyping(Boolean(data.partnerTyping));
        }
      } catch {
        /* transient network error: next poll retries */
      }
    };
    void poll();
    const id = setInterval(poll, 1500);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [phase, session?.roomId]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------------ sending ----------------------------- */

  const send = useCallback(async () => {
    const s = sessionRef.current;
    const text = draft.trim();
    if (!s?.roomId || !text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api(`/api/room/${s.roomId}/messages`, s, {
        method: "POST",
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (res.status === 410 || data.status === "ended") {
        setSession(null);
        setMessages([]);
        setEndedReason(
          "Your partner left, so this conversation has been deleted.",
        );
        setPhase("ended");
        return;
      }
      if (!res.ok) throw new Error(data.error ?? "Could not send");
      setMessages((prev) =>
        prev.some((m) => m.id === data.message.id)
          ? prev
          : [...prev, data.message],
      );
      setDraft("");
      textareaRef.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send");
    } finally {
      setBusy(false);
    }
  }, [draft, busy]);

  const onDraftChange = (value: string) => {
    setDraft(value.slice(0, MAX_LENGTH));
    const s = sessionRef.current;
    const now = Date.now();
    if (s?.roomId && value && now - lastTypingSent.current > 2000) {
      lastTypingSent.current = now;
      void api(`/api/room/${s.roomId}/typing`, s, { method: "POST" }).catch(
        () => {},
      );
    }
  };

  const insertMath = (block: boolean) => {
    const snippet = block ? "$$x^2 + y^2 = z^2$$" : "$e^{i\\pi} + 1 = 0$";
    setDraft((d) => (d ? `${d} ${snippet}` : snippet).slice(0, MAX_LENGTH));
    setShowPreview(true);
    textareaRef.current?.focus();
  };

  /* -------------------------------- render ---------------------------- */

  return (
    <main className="shell">
      <header className="topbar">
        <div className="logo">
          <span className="logo-mark">◐</span> AnonChat
        </div>
        <span className="privacy-pill">
          No accounts · No history · Deleted on leave
        </span>
      </header>

      {phase === "idle" && (
        <>
          <section className="card hero">
            <h1>
              Talk to a stranger.
              <br />
              <span className="grad">Leave no trace.</span>
            </h1>
            <p>
              You are paired randomly with one anonymous person. No sign-up,
              no profile, no chat history — the moment either of you leaves,
              the whole conversation is deleted from the server.
            </p>
            <button
              className="btn-primary"
              onClick={startChat}
              disabled={busy}
            >
              {busy ? "Finding someone…" : "Start chatting →"}
            </button>
            {error && <div className="error-note">{error}</div>}
            <div className="math-demo">
              Math works too: type <code>$x^2$</code> or{" "}
              <code>{"$$\\int_0^1 x^2\\,dx$$"}</code>
              <div style={{ marginTop: 8 }}>
                <MathText text={"$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$"} />
              </div>
            </div>
          </section>

          <section className="features">
            <div className="card feature">
              <div className="icon">🎭</div>
              <h3>Fully anonymous</h3>
              <p>
                A random nickname each time. No accounts, no tracking, no
                analytics.
              </p>
            </div>
            <div className="card feature">
              <div className="icon">🗑️</div>
              <h3>Deleted on leave</h3>
              <p>
                End, skip, or close the tab and the messages are wiped from
                storage immediately — not archived, not hidden.
              </p>
            </div>
            <div className="card feature">
              <div className="icon">∑</div>
              <h3>LaTeX built in</h3>
              <p>
                Beautiful math with KaTeX: inline <code>$…$</code> and block{" "}
                <code>$$…$$</code>, with a live preview while you type.
              </p>
            </div>
          </section>
        </>
      )}

      {phase === "waiting" && session && (
        <section className="card waiting">
          <div className="spinner" />
          <h2>Finding you a stranger…</h2>
          <p>
            You are <span className="you-are">{session.nickname}</span> for
            this chat. Hang tight — pairing is random and first-come,
            first-served.
          </p>
          <button className="btn-ghost" onClick={cancelWaiting}>
            Cancel
          </button>
        </section>
      )}

      {phase === "chatting" && session && (
        <section className="card chat-card">
          <div className="chat-head">
            <div className="avatar">
              {(session.partnerNickname ?? "?").charAt(0)}
            </div>
            <div className="who">
              <div className="name">{session.partnerNickname}</div>
              <div className="sub">
                <span className="dot" /> anonymous · you are{" "}
                {session.nickname}
              </div>
            </div>
            <div className="head-actions">
              <button className="btn-ghost" onClick={skip} disabled={busy}>
                Skip ⏭
              </button>
              <button
                className="btn-ghost btn-danger"
                onClick={() =>
                  endChat(
                    "You ended the chat. The conversation has been deleted from the server.",
                  )
                }
              >
                End chat
              </button>
            </div>
          </div>

          <div className="messages" ref={scrollRef}>
            <div className="system-note">
              🔒 You are now chatting with {session.partnerNickname}. This
              conversation is deleted the moment either of you leaves. Be
              kind, and never share personal info.
            </div>
            {messages.map((m) => {
              const mine = m.senderId === session.userId;
              return (
                <div
                  key={m.id}
                  className={`bubble-row ${mine ? "mine" : "theirs"}`}
                >
                  <div className="bubble">
                    <MathText text={m.text} />
                  </div>
                  <div className="msg-time">
                    {new Date(m.ts).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </div>
                </div>
              );
            })}
            {partnerTyping && (
              <div className="typing">
                {session.partnerNickname} is typing
                <span className="typing-dots">
                  <span />
                  <span />
                  <span />
                </span>
              </div>
            )}
          </div>

          <div className="composer">
            <div className="composer-row">
              <textarea
                ref={textareaRef}
                value={draft}
                rows={2}
                placeholder="Say hello…  (Enter to send, Shift+Enter for a new line)"
                onChange={(e) => onDraftChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <button
                className="send-btn"
                onClick={() => void send()}
                disabled={busy || !draft.trim()}
              >
                Send
              </button>
            </div>
            {showPreview && draft.trim() && (
              <div className="preview">
                <div className="preview-label">Preview</div>
                <MathText text={draft} />
              </div>
            )}
            <div className="composer-meta">
              <span>
                Math: <code>$x^2$</code> inline · <code>$$…$$</code> block
              </span>
              <button type="button" onClick={() => insertMath(false)}>
                Insert $…$
              </button>
              <button type="button" onClick={() => insertMath(true)}>
                Insert $$…$$
              </button>
              <button
                type="button"
                onClick={() => setShowPreview((v) => !v)}
              >
                {showPreview ? "Hide preview" : "Show preview"}
              </button>
              <span className="spacer" />
              <span>
                {draft.length}/{MAX_LENGTH}
              </span>
            </div>
            {error && <div className="error-note">{error}</div>}
          </div>
        </section>
      )}

      {phase === "ended" && (
        <section className="card ended">
          <h2>Chat ended</h2>
          <p>{endedReason}</p>
          <div className="ended-actions">
            <button
              className="btn-primary"
              onClick={startChat}
              disabled={busy}
            >
              {busy ? "Finding someone…" : "Find someone new →"}
            </button>
            <button
              className="btn-ghost"
              onClick={() => setPhase("idle")}
            >
              Back home
            </button>
          </div>
          {error && <div className="error-note">{error}</div>}
        </section>
      )}

      <footer className="footer">
        Chats live only in temporary KV storage while both people are present
        and are deleted immediately when either person leaves. Nothing is
        saved to a database, and there is no account to delete.
      </footer>
    </main>
  );
}
