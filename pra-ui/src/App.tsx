import { useState, useEffect, useRef, useCallback } from "react";
import { Send, PanelLeftClose, PanelLeft, Square, RefreshCw } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { UserBubble, BotBubble } from "./components/ChatBubbles";
import { EmptyState } from "./components/EmptyState";
import { IngestPage } from "./components/IngestPage";
import { fetchHealth, fetchInstructions, sendQuestionStream, createSession, loadSessionHistory } from "./api";
import type { HealthResponse, Instructions, ChatResponse } from "./api";
import "./App.css";

interface Message {
  role: "user" | "assistant";
  content?: string;
  response?: ChatResponse;
  timestamp: Date;
}

export default function App() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  // True once the answer text is complete and only the source check is running:
  // the user can already type, sending waits until the check has finished
  // (the turn is saved to the history after the check, so an earlier follow-up
  // would miss this answer as context).
  const [checkingSources, setCheckingSources] = useState(false);
  const [error, setError] = useState("");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [instructions, setInstructions] = useState<Instructions>({});
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [view, setView] = useState<"chat" | "ingest">("chat");

  // Session ID — persisted in localStorage so page refreshes resume the same session
  const [sessionId, setSessionId] = useState<string | null>(() => {
    return localStorage.getItem("pra_session_id");
  });

  // Bumped after every completed turn so the history sidebar refetches its list
  const [historyVersion, setHistoryVersion] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const prevMsgCount = useRef(0);
  const stickToBottom = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const streamRef = useRef<ChatResponse | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastQuestionRef = useRef<string>("");

  useEffect(() => {
    fetchHealth().then(setHealth).catch(() => setHealth(null));
    fetchInstructions().then(setInstructions).catch(() => { });

    // Create a new session if none stored (first visit or cleared storage)
    if (!localStorage.getItem("pra_session_id")) {
      createSession()
        .then((id) => {
          localStorage.setItem("pra_session_id", id);
          setSessionId(id);
        })
        .catch((err) => {
          // Non-fatal: app still works in stateless mode if DB is unavailable
          console.warn("Could not create session:", err);
        });
    }
  }, []);

  useEffect(() => {
    const container = messagesRef.current;
    const added = messages.length !== prevMsgCount.current;
    prevMsgCount.current = messages.length;

    // While a reply streams in (same message count) only follow the bottom if
    // the user is already near it, and use an instant jump instead of a smooth
    // animation — restarting a smooth scroll on every token is what glitches.
    if (container && !added) {
      const nearBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight < 120;
      if (!nearBottom) return;
      bottomRef.current?.scrollIntoView({ behavior: "auto" });
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  // Keep the view pinned to the bottom when content height changes *after* the
  // message state settled — e.g. a Mermaid diagram that renders asynchronously
  // once its source is complete. Without this the late reflow pushes the last
  // message upward and the chat appears to "jump". Only follows when the user
  // was already at the bottom, so manual scroll-up is respected.
  useEffect(() => {
    const container = messagesRef.current;
    if (!container) return;

    const pin = () => {
      if (stickToBottom.current) container.scrollTop = container.scrollHeight;
    };

    const ro = new ResizeObserver(pin);
    const observeChildren = () => {
      ro.disconnect();
      for (const child of Array.from(container.children)) ro.observe(child);
    };
    observeChildren();

    const mo = new MutationObserver(observeChildren);
    mo.observe(container, { childList: true });

    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);

  // Track whether the user is parked near the bottom so async growth only
  // auto-scrolls when they haven't scrolled up to read earlier content.
  const handleMessagesScroll = useCallback(() => {
    const el = messagesRef.current;
    if (!el) return;
    stickToBottom.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  const submit = useCallback(
    async (question: string) => {
      const q = question.trim();
      if (!q || loading) return;
      setInput("");
      setError("");
      lastQuestionRef.current = q;

      setMessages((m) => [...m, { role: "user", content: q, timestamp: new Date() }]);
      setLoading(true);

      const controller = new AbortController();
      abortRef.current = controller;

      // Initialise streaming accumulator
      const streamResponse: ChatResponse = {
        question: q,
        rewritten_question: q,
        is_followup: false,
        intent: "exploratory",
        answer: "",
        retrieval_modes_used: [],
        evidence: [],
        confidence: null,
        warning: null,
        clarification_needed: null,
        grounding: null,
      };
      streamRef.current = streamResponse;

      // Placeholder assistant bubble
      setMessages((m) => [...m, { role: "assistant", response: { ...streamResponse }, timestamp: new Date() }]);

      const snapshot = () => {
        const s = { ...streamRef.current! };
        setMessages((m) => {
          const updated = m.slice();
          updated[updated.length - 1] = { ...updated[updated.length - 1], response: s };
          return updated;
        });
      };

      try {
        await sendQuestionStream(
          q,
          instructions,
          {
            // Stage 1 + 2 result
            onPipeline: (data) => {
              if (!streamRef.current) return;
              streamRef.current.rewritten_question = data.rewritten_question;
              streamRef.current.is_followup = data.is_followup;
              streamRef.current.intent = data.intent;
              snapshot();
            },
            // Stage 3 — clarification needed
            onClarification: (message) => {
              if (!streamRef.current) return;
              streamRef.current.answer = message;
              streamRef.current.clarification_needed = message;
              snapshot();
            },
            onRetrieval: (data) => {
              if (!streamRef.current) return;
              streamRef.current.retrieval_modes_used = data.retrieval_modes_used;
              streamRef.current.evidence = data.evidence as ChatResponse["evidence"];
              streamRef.current.warning = data.warning ?? null;
              snapshot();
            },
            onToken: (text) => {
              if (!streamRef.current) return;
              streamRef.current.answer += text;
              snapshot();
            },
            // Documents behind each PRA name: chips appear while the answer streams
            onSources: (names) => {
              if (!streamRef.current) return;
              streamRef.current.sources_map = names;
              snapshot();
            },
            // Answer finished; the evidence check is running
            onReviewing: () => {
              if (!streamRef.current) return;
              streamRef.current.reviewing = true;
              snapshot();
              setCheckingSources(true);
              setTimeout(() => inputRef.current?.focus(), 50);
            },
            // Output review layer — % of answer grounded in evidence
            onGrounding: (report) => {
              if (!streamRef.current) return;
              streamRef.current.reviewing = false;
              streamRef.current.grounding = report;
              snapshot();
            },
            // Stage 7 — history now lives in DB; nothing to update client-side
            onDone: (data) => {
              if (!streamRef.current) return;
              streamRef.current.confidence = data.confidence;
              streamRef.current.reviewing = false;
              snapshot();
              setHistoryVersion((v) => v + 1);
            },
            onError: (errMsg) => {
              setError(errMsg);
            },
          },
          sessionId,
          controller.signal,
        );
      } catch (e: unknown) {
        if ((e as Error).name !== "AbortError") {
          setError((e as Error).message ?? "An unexpected error occurred");
        }
      }

      streamRef.current = null;
      abortRef.current = null;
      setCheckingSources(false);
      setLoading(false);
      setTimeout(() => inputRef.current?.focus(), 50);
    },
    [loading, instructions, sessionId]
  );

  // Stop the in-flight stream — keeps whatever text has been generated so far
  const stopGenerating = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // Retry the last failed question
  const retryLast = useCallback(() => {
    if (lastQuestionRef.current) submit(lastQuestionRef.current);
  }, [submit]);

  // New session — clear localStorage + messages + create fresh session
  const startNewSession = useCallback(async () => {
    localStorage.removeItem("pra_session_id");
    setMessages([]);
    setError("");
    try {
      const id = await createSession();
      localStorage.setItem("pra_session_id", id);
      setSessionId(id);
    } catch (err) {
      console.warn("Failed to create new session:", err);
      setSessionId(null);
    }
  }, []);

  // Switch to a past conversation — loads full history from Postgres and
  // replaces the current message list, like clicking a chat in ChatGPT's sidebar.
  const loadSession = useCallback(async (id: string) => {
    if (id === sessionId) return;
    abortRef.current?.abort();
    setError("");
    setHistoryLoading(true);
    try {
      const turns = await loadSessionHistory(id);
      const loaded: Message[] = turns.map((t) => {
        if (t.role === "user") {
          return { role: "user", content: t.raw_content, timestamp: new Date(t.timestamp ?? Date.now()) };
        }
        const response: ChatResponse = {
          question: "",
          rewritten_question: "",
          is_followup: t.is_followup,
          intent: t.intent ?? "exploratory",
          answer: t.raw_content,
          retrieval_modes_used: t.modes_used,
          evidence: [],
          confidence: t.confidence,
          warning: null,
          clarification_needed: null,
          grounding: t.grounding ?? null,   // source chips + % badge, as when first answered
        };
        return { role: "assistant", response, timestamp: new Date(t.timestamp ?? Date.now()) };
      });
      setMessages(loaded);
      localStorage.setItem("pra_session_id", id);
      setSessionId(id);
    } catch (err) {
      setError((err as Error).message ?? "Failed to load conversation");
    } finally {
      setHistoryLoading(false);
    }
  }, [sessionId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit(input);
    }
  };

  const handleTextareaInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 140) + "px";
  };


  return (
    <div className="app-layout">
      <Sidebar
        instructions={instructions}
        onInstructionsChange={setInstructions}
        collapsed={!sidebarOpen}
        currentSessionId={sessionId}
        historyVersion={historyVersion}
        onSelectSession={(id) => { setView("chat"); loadSession(id); }}
        onNewChat={() => { setView("chat"); startNewSession(); }}
        onOpenIngest={() => setView("ingest")}
      />
      <div className="main-panel">
        <header className="app-header">
          <button className="sidebar-toggle-btn" onClick={() => setSidebarOpen((o) => !o)} title={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}>
            {sidebarOpen ? <PanelLeftClose size={18} /> : <PanelLeft size={18} />}
          </button>
          <div className="app-header__logo">
            <svg viewBox="0 0 48 48" width="28" height="28">
              <defs><linearGradient id="hbg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stopColor="#2563eb" /><stop offset="100%" stopColor="#7c3aed" /></linearGradient></defs>
              <circle cx="24" cy="24" r="22" fill="url(#hbg)" />
              <circle cx="24" cy="14" r="3.5" fill="#93c5fd" opacity="0.9" />
              <circle cx="14" cy="30" r="3" fill="#93c5fd" opacity="0.8" />
              <circle cx="34" cy="30" r="3" fill="#93c5fd" opacity="0.8" />
              <line x1="24" y1="17" x2="14" y2="27" stroke="#bfdbfe" strokeWidth="1.5" opacity="0.7" />
              <line x1="24" y1="17" x2="34" y2="27" stroke="#bfdbfe" strokeWidth="1.5" opacity="0.7" />
              <line x1="14" y1="30" x2="34" y2="30" stroke="#bfdbfe" strokeWidth="1" opacity="0.5" />
            </svg>
          </div>
          <div>
            <div className="app-header__title">Payment Reference Architecture</div>
            <div className="app-header__subtitle">Knowledge Graph Assistant for Business Analysts</div>
          </div>
          <div className="app-header__actions">
            {health && (
              <span className={`status-pill ${health.graph_ready ? "status-pill--connected" : "status-pill--disconnected"}`}>
                <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor", display: "inline-block" }} />
                {health.graph_ready ? `${health.graph_backend_label ?? "Neo4j"} Ready` : "Offline"}
              </span>
            )}
          </div>
        </header>
        {view === "ingest" ? <IngestPage /> : (<>
          <div className="messages-container" ref={messagesRef} onScroll={handleMessagesScroll}>
            {historyLoading ? (
              <div className="loading-indicator">
                <div className="typing-dots"><span /><span /><span /></div>
                <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Loading conversation...</span>
              </div>
            ) : messages.length === 0 && !loading ? (
              <EmptyState onHint={submit} />
            ) : (
              messages.map((m, i) =>
                m.role === "user" ? (
                  <UserBubble key={i} text={m.content!} />
                ) : (
                  loading && m.response?.answer === "" ? null : (
                    <BotBubble key={i} msg={m.response!} streaming={loading && i === messages.length - 1} />
                  )
                )
              )
            )}
            {loading && messages[messages.length - 1]?.response?.answer === "" && (
              <div className="loading-indicator">
                <div className="message-avatar message-avatar--bot">🤖</div>
                <div className="typing-dots"><span /><span /><span /></div>
                <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Querying knowledge graph...</span>
              </div>
            )}
            {error && (
              <div className="error-banner">
                <span>{error}</span>
                <button className="error-retry-btn" onClick={retryLast} title="Retry last question">
                  <RefreshCw size={12} /> Retry
                </button>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
          <div className="input-container">
            <div className="input-wrapper">
              <textarea ref={inputRef} className="input-textarea" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={handleKeyDown} onInput={handleTextareaInput} placeholder="Ask about payment domains, business functions, rules, activities..." rows={1} disabled={loading && !checkingSources} />
              {loading ? (
                <button className="send-btn send-btn--stop" onClick={stopGenerating} title="Stop generating">
                  <Square size={16} fill="currentColor" />
                </button>
              ) : (
                <button className="send-btn" onClick={() => submit(input)} disabled={!input.trim()} title="Send message">
                  <Send size={18} />
                </button>
              )}
            </div>
            <p className="input-hint">
              {checkingSources
                ? "Checking sources… you can type now; Enter sends once the check is done (or press Stop)"
                : <>Press Enter to send &middot; Shift+Enter for new line</>}
            </p>
          </div>
        </>)}
      </div>
    </div>
  );
}
