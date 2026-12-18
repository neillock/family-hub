import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  Lightbulb,
  Music,
  Pause,
  Play,
  Power,
  RotateCcw,
  Send,
  Sparkles,
  Speaker,
  Square,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { api } from '../api';
import { colorKeyFromHex, formatEventTime, formatShortDate, isSafeLocalArtUrl, parseEventDate } from '../utils';

const QUICK_PROMPTS = [
  { label: "What's on this week?", Icon: CalendarDays },
  { label: 'Which lights are on?', Icon: Lightbulb },
  { label: 'Turn off Living Room lights', Icon: Lightbulb },
  { label: "What's playing on Sonos?", Icon: Speaker },
];

const TAB_LABELS = {
  today: 'Today',
  calendar: 'Calendar',
  home: 'Lights',
  sonos: 'Sonos',
  jukebox: 'Jukebox',
  chores: 'Chores',
  meals: 'Meals',
  screensaver: 'Screensaver',
};

function stripMarkdownForSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/^#{1,3}\s+/gm, '')
    .replace(/^[-*•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function modelLabel(modelId) {
  if (!modelId) return 'Gemini';
  if (modelId.includes('flash-lite')) return 'Flash Lite';
  if (modelId.includes('hydrogen')) return 'Gemini 4';
  return modelId;
}

/**
 * Pure-React, XSS-safe inline Markdown parser (**bold**, *italic*, `code`).
 * Never uses innerHTML or dangerouslySetInnerHTML.
 */
function renderInlineMarkdown(text) {
  const str = String(text || '');
  const nodes = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let match;
  let key = 0;

  while ((match = tokenRe.exec(str)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(str.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={`c-${key++}`} className="gemini-inline-code">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={`i-${key++}`}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < str.length) {
    nodes.push(str.slice(lastIdx));
  }
  return nodes;
}

/**
 * Pure-React block Markdown renderer (headings, bullet lists, numbered lists, paragraphs).
 */
function MarkdownMessage({ text }) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Heading (# / ## / ###)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push(
        <div key={`h-${blockKey++}`} className="gemini-md-heading">
          {renderInlineMarkdown(headingMatch[2])}
        </div>
      );
      i += 1;
      continue;
    }

    // Unordered list (* / - / •)
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${blockKey++}`} className="gemini-md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list (1. / 2.)
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${blockKey++}`} className="gemini-md-list gemini-md-ol">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Regular paragraph (merge consecutive plain lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,3})\s+/.test(lines[i].trim()) &&
      !/^[-*•]\s+/.test(lines[i].trim()) &&
      !/^\d+[.)]\s+/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push(
      <p key={`p-${blockKey++}`} className="gemini-md-p">
        {paraLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInlineMarkdown(pl)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className="gemini-md">{blocks}</div>;
}

export function GeminiView({
  onNavigate,
  onRefreshBootstrap,
  onRefreshTapo,
  onRefreshSonos,
  onToast,
  onError,
}) {
  const [status, setStatus] = useState(null);
  const [mode, setMode] = useState('auto'); // 'auto' | 'fast' | 'smart'
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState([]);
  const [speakReplies, setSpeakReplies] = useState(true);
  const [isSpeaking, setIsSpeaking] = useState(false);

  const inputRef = useRef(null);

  const speechSupported =
    typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined';

  function stopSpeaking() {
    if (!speechSupported) return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
    setIsSpeaking(false);
  }

  function speakText(rawText) {
    if (!speakReplies || !speechSupported) return;
    const clean = stripMarkdownForSpeech(rawText);
    if (!clean) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = 'en-GB';
      utter.rate = 1.02;
      const voices = window.speechSynthesis.getVoices?.() || [];
      const ukVoice =
        voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en-gb')) ||
        voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en'));
      if (ukVoice) utter.voice = ukVoice;
      utter.onstart = () => setIsSpeaking(true);
      utter.onend = () => setIsSpeaking(false);
      utter.onerror = () => setIsSpeaking(false);
      window.speechSynthesis.speak(utter);
    } catch {
      setIsSpeaking(false);
    }
  }

  useEffect(() => {
    let active = true;
    api
      .getGeminiStatus()
      .then((res) => {
        if (active) setStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
      stopSpeaking();
    };
  }, []);

  function handleAssistantResult(res, spokenOverride = false) {
    const botMsg = {
      id: `a-${Date.now()}`,
      role: 'assistant',
      text: res.reply || 'Done!',
      model: res.model,
      actions: Array.isArray(res.actions) ? res.actions : [],
      widgets: Array.isArray(res.widgets) ? res.widgets : [],
      ts: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
    };
    setMessages((prev) => [botMsg, ...prev]);
    if (res.usage && res.limits) {
      setStatus((prev) => ({
        ...(prev || {}),
        configured: true,
        usage: res.usage,
        limits: res.limits,
      }));
    }

    if (spokenOverride || speakReplies) {
      speakText(botMsg.text);
    }

    // Refresh affected hub sections silently after tool execution
    const toolNames = new Set((res.actions || []).map((a) => a.tool));
    if (toolNames.has('create_calendar_event') && onRefreshBootstrap) {
      onRefreshBootstrap();
    }
    if (toolNames.has('control_lights') && onRefreshTapo) {
      onRefreshTapo();
    }
    if (toolNames.has('control_sonos') && onRefreshSonos) {
      setTimeout(() => onRefreshSonos(), 500);
    }

    // Navigate directly when Gemini invokes open_dashboard
    if (res.navigateTo && onNavigate) {
      setTimeout(() => onNavigate(res.navigateTo), 450);
    }
  }

  async function sendMessage(rawText) {
    const text = String(rawText ?? input).trim();
    if (!text || sending) return;
    stopSpeaking();

    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      text,
      ts: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
    };
    setMessages((prev) => [userMsg, ...prev]);
    setInput('');
    setSending(true);

    try {
      const res = await api.geminiChat(text, mode);
      handleAssistantResult(res, false);
    } catch (err) {
      const errMsg = err?.message || 'Gemini could not respond right now';
      onError(errMsg);
      setMessages((prev) => [
        {
          id: `e-${Date.now()}`,
          role: 'error',
          text: errMsg,
          ts: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
        },
        ...prev,
      ]);
    } finally {
      setSending(false);
    }
  }

  async function handleReset() {
    try {
      await api.geminiReset();
      setMessages([]);
      onToast('Started a fresh Gemini chat');
    } catch (err) {
      onError(err?.message || 'Could not reset chat');
    }
  }

  async function handleWidgetToggleLight(msgId, dev) {
    const nextOn = !dev.isOn;
    setMessages((prev) =>
      prev.map((m) =>
        m.id !== msgId
          ? m
          : {
              ...m,
              widgets: (m.widgets || []).map((w) =>
                w.type !== 'lights'
                  ? w
                  : {
                      ...w,
                      devices: w.devices.map((d) =>
                        d.host === dev.host ? { ...d, isOn: nextOn } : d
                      ),
                    }
              ),
            }
      )
    );
    try {
      await api.tapoToggle(dev.host);
      if (onRefreshTapo) onRefreshTapo();
    } catch (err) {
      onError(err?.message || `Could not toggle ${dev.alias}`);
    }
  }

  async function handleWidgetSonosToggle(msgId, room) {
    const nextPlaying = room.transportState !== 'PLAYING';
    setMessages((prev) =>
      prev.map((m) =>
        m.id !== msgId
          ? m
          : {
              ...m,
              widgets: (m.widgets || []).map((w) =>
                w.type !== 'sonos'
                  ? w
                  : {
                      ...w,
                      rooms: w.rooms.map((r) =>
                        r.id === room.id
                          ? { ...r, transportState: nextPlaying ? 'PLAYING' : 'PAUSED_PLAYBACK' }
                          : r
                      ),
                    }
              ),
            }
      )
    );
    try {
      await api.sonosTransport(room.id, 'toggle');
      if (onRefreshSonos) setTimeout(() => onRefreshSonos(), 400);
    } catch (err) {
      onError(err?.message || `Could not toggle ${room.name}`);
    }
  }

  async function handleWidgetSonosVolume(msgId, room, delta) {
    const nextVol = Math.max(0, Math.min(100, (Number(room.volume) || 0) + delta));
    setMessages((prev) =>
      prev.map((m) =>
        m.id !== msgId
          ? m
          : {
              ...m,
              widgets: (m.widgets || []).map((w) =>
                w.type !== 'sonos'
                  ? w
                  : {
                      ...w,
                      rooms: w.rooms.map((r) =>
                        r.id === room.id ? { ...r, volume: nextVol } : r
                      ),
                    }
              ),
            }
      )
    );
    try {
      await api.sonosVolume(room.id, { delta });
      if (onRefreshSonos) onRefreshSonos();
    } catch (err) {
      onError(err?.message || `Could not adjust volume on ${room.name}`);
    }
  }

  const todayReqs = status?.usage?.today?.requests ?? 0;
  const maxReqs = status?.limits?.dailyRequestLimit ?? 80;
  const todayEstUsd = status?.usage?.today?.estUsd ?? 0;

  return (
    <section className="gemini-layout" aria-label="Gemini Home Assistant">
      <div className="view-header">
        <div className="view-title-group">
          <div className="gemini-hero-badge" aria-hidden="true">
            <Sparkles size={20} />
          </div>
          <div>
            <h1 className="view-title">Gemini Assistant</h1>
            <div className="gemini-subtitle">
              {todayReqs} of {maxReqs} messages today · ~${todayEstUsd.toFixed(3)}
            </div>
          </div>
        </div>

        <div className="view-actions">
          <div className="pill-group" role="tablist" aria-label="Gemini model mode">
            {[
              { id: 'auto', label: 'Auto' },
              { id: 'fast', label: 'Fast' },
              { id: 'smart', label: 'Smart' },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={mode === m.id}
                className={mode === m.id ? 'pill-tab active' : 'pill-tab'}
                onClick={() => setMode(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>

          {speechSupported && (
            <button
              type="button"
              className={speakReplies ? 'btn btn-secondary btn-sm' : 'btn btn-subtle btn-sm'}
              aria-pressed={speakReplies}
              onClick={() => {
                if (isSpeaking) {
                  stopSpeaking();
                } else {
                  setSpeakReplies((v) => !v);
                }
              }}
              title={isSpeaking ? 'Stop speaking' : speakReplies ? 'Spoken replies On' : 'Spoken replies Muted'}
            >
              {isSpeaking ? (
                <>
                  <Square size={14} />
                  <span>Stop</span>
                </>
              ) : speakReplies ? (
                <>
                  <Volume2 size={15} />
                  <span>Voice On</span>
                </>
              ) : (
                <>
                  <VolumeX size={15} />
                  <span>Muted</span>
                </>
              )}
            </button>
          )}

          {messages.length > 0 && (
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              onClick={handleReset}
              disabled={sending}
            >
              <RotateCcw size={15} />
              <span>New Chat</span>
            </button>
          )}
        </div>
      </div>

      {status && !status.configured && (
        <div className="card smart-empty">
          <Sparkles size={32} />
          <h2>Gemini Not Configured Yet</h2>
          <p className="secondary">
            Add <code>GEMINI_API_KEY</code> to <code>.env</code> on the Raspberry Pi and restart the service.
          </p>
        </div>
      )}

      {/* Top-pinned Composer — stays cleanly ABOVE the Fire HD 10 on-screen keyboard */}
      <div className="gemini-composer-shell">
        <form
          className="gemini-composer-form"
          onSubmit={(e) => {
            e.preventDefault();
            sendMessage();
          }}
        >
          <input
            ref={inputRef}
            type="text"
            className="gemini-composer-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask about plans, switch lights, or play Sonos…"
            maxLength={1500}
            disabled={sending || (status && !status.configured)}
          />
          <button
            type="submit"
            className="btn btn-primary gemini-send-btn"
            disabled={sending || !input.trim() || (status && !status.configured)}
          >
            <Send size={17} />
            <span>{sending ? 'Thinking…' : 'Ask'}</span>
          </button>
        </form>

        <div className="gemini-quick-chips" aria-label="Quick prompts">
          {QUICK_PROMPTS.map(({ label, Icon }) => (
            <button
              key={label}
              type="button"
              className="gemini-prompt-chip"
              disabled={sending || (status && !status.configured)}
              onClick={() => sendMessage(label)}
            >
              <Icon size={14} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Chat Transcript (newest at top so latest reply is always visible above Fire keyboard) */}
      <div className="gemini-thread">
        {sending && (
          <div className="gemini-row gemini-row-assistant">
            <div className="gemini-avatar" aria-hidden="true">
              <Sparkles size={16} />
            </div>
            <div className="gemini-bubble gemini-bubble-assistant is-thinking">
              <span className="muted">Gemini is thinking…</span>
            </div>
          </div>
        )}

        {messages.length === 0 && !sending ? (
          <div className="gemini-welcome-grid">
            <div className="card gemini-capability-card">
              <div className="gemini-cap-head">
                <CalendarDays size={18} className="gemini-sparkle-icon" />
                <strong>Calendar &amp; Invites</strong>
              </div>
              <p className="secondary">
                &ldquo;What&rsquo;s on for the kids this week?&rdquo; or &ldquo;Add swimming every Tuesday at 4pm until Easter&rdquo;
              </p>
              {onNavigate && (
                <button
                  type="button"
                  className="gemini-jump-btn"
                  onClick={() => onNavigate('calendar')}
                >
                  <span>Open Calendar</span>
                  <ArrowUpRight size={14} />
                </button>
              )}
            </div>

            <div className="card gemini-capability-card">
              <div className="gemini-cap-head">
                <Lightbulb size={18} className="gemini-sparkle-icon" />
                <strong>Lights &amp; Rooms</strong>
              </div>
              <p className="secondary">
                &ldquo;Turn off all Garden &amp; Porch lights&rdquo;, &ldquo;Turn on the piano lamp&rdquo;, or &ldquo;Open Lights&rdquo;
              </p>
              {onNavigate && (
                <button
                  type="button"
                  className="gemini-jump-btn"
                  onClick={() => onNavigate('home')}
                >
                  <span>Open Lights</span>
                  <ArrowUpRight size={14} />
                </button>
              )}
            </div>

            <div className="card gemini-capability-card">
              <div className="gemini-cap-head">
                <Speaker size={18} className="gemini-sparkle-icon" />
                <strong>Sonos &amp; Spotify</strong>
              </div>
              <p className="secondary">
                &ldquo;Play chilled acoustic in the Dining Room&rdquo;, &ldquo;Set Office volume to 25&rdquo;, or &ldquo;Open Sonos&rdquo;
              </p>
              {onNavigate && (
                <button
                  type="button"
                  className="gemini-jump-btn"
                  onClick={() => onNavigate('sonos')}
                >
                  <span>Open Sonos</span>
                  <ArrowUpRight size={14} />
                </button>
              )}
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className="gemini-row gemini-row-user">
                  <div className="gemini-bubble gemini-bubble-user">
                    <div className="gemini-user-text">{msg.text}</div>
                    <div className="gemini-bubble-meta">{msg.ts}</div>
                  </div>
                </div>
              );
            }

            if (msg.role === 'error') {
              return (
                <div key={msg.id} className="gemini-row gemini-row-assistant">
                  <div className="gemini-avatar is-error" aria-hidden="true">
                    <AlertCircle size={16} />
                  </div>
                  <div className="gemini-bubble gemini-bubble-error">
                    <div className="gemini-md-p">{msg.text}</div>
                    <div className="gemini-bubble-meta">{msg.ts}</div>
                  </div>
                </div>
              );
            }

            const jumpTabs = Array.from(
              new Set(
                (msg.actions || [])
                  .map((a) => a.targetTab)
                  .filter((t) => Boolean(t && TAB_LABELS[t]))
              )
            );

            return (
              <div key={msg.id} className="gemini-row gemini-row-assistant">
                <div className="gemini-avatar" aria-hidden="true">
                  <Sparkles size={16} />
                </div>
                <div className="gemini-bubble gemini-bubble-assistant">
                  {msg.actions && msg.actions.length > 0 && (
                    <div className="gemini-actions-row">
                      {msg.actions.map((act, idx) =>
                        act.targetTab && onNavigate ? (
                          <button
                            key={`${msg.id}-act-${idx}`}
                            type="button"
                            className={
                              act.ok
                                ? 'gemini-action-pill is-ok is-clickable'
                                : 'gemini-action-pill is-err is-clickable'
                            }
                            onClick={() => onNavigate(act.targetTab)}
                          >
                            {act.ok ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                            <span>{act.summary}</span>
                            <ArrowUpRight size={13} />
                          </button>
                        ) : (
                          <span
                            key={`${msg.id}-act-${idx}`}
                            className={act.ok ? 'gemini-action-pill is-ok' : 'gemini-action-pill is-err'}
                          >
                            {act.ok ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                            <span>{act.summary}</span>
                          </span>
                        )
                      )}
                    </div>
                  )}

                  <MarkdownMessage text={msg.text} />

                  {msg.widgets && msg.widgets.length > 0 && (
                    <div className="gemini-widgets-stack">
                      {msg.widgets.map((widget, wIdx) => {
                        if (widget.type === 'lights' && widget.devices?.length > 0) {
                          return (
                            <div key={`wl-${wIdx}`} className="gemini-widget-card">
                              <div className="gemini-widget-head">
                                <Lightbulb size={15} className="gemini-sparkle-icon" />
                                <span>{widget.title || 'Lights'}</span>
                              </div>
                              <div className="gemini-lights-grid">
                                {widget.devices.map((dev) => (
                                  <button
                                    key={dev.host}
                                    type="button"
                                    className={
                                      dev.isOn
                                        ? 'gemini-light-pill is-on'
                                        : 'gemini-light-pill'
                                    }
                                    aria-pressed={Boolean(dev.isOn)}
                                    onClick={() => handleWidgetToggleLight(msg.id, dev)}
                                  >
                                    <Power size={14} />
                                    <span className="truncate">{dev.alias}</span>
                                    <span className="gemini-light-state">
                                      {dev.isOn ? 'On' : 'Off'}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        }

                        if (widget.type === 'sonos' && widget.rooms?.length > 0) {
                          return (
                            <div key={`ws-${wIdx}`} className="gemini-widget-card">
                              {widget.rooms.map((room) => {
                                const isPlaying = room.transportState === 'PLAYING';
                                const artUrl = isSafeLocalArtUrl(room.track?.artProxyUrl)
                                  ? room.track.artProxyUrl
                                  : null;
                                return (
                                  <div key={room.id} className="gemini-sonos-row">
                                    <div className="sonos-pill-art">
                                      {artUrl ? <img src={artUrl} alt="" /> : <Music size={18} />}
                                    </div>
                                    <div className="sonos-pill-text">
                                      <div className="sonos-pill-room truncate">{room.name}</div>
                                      <div className="sonos-pill-track truncate">
                                        {room.track?.title || 'Ready to play'}
                                      </div>
                                      {room.track?.artist && (
                                        <div className="sonos-pill-artist truncate">
                                          {room.track.artist}
                                        </div>
                                      )}
                                    </div>
                                    <div className="sonos-pill-controls">
                                      <button
                                        type="button"
                                        className="sonos-mini-btn"
                                        aria-label={`Volume down on ${room.name}`}
                                        onClick={() => handleWidgetSonosVolume(msg.id, room, -2)}
                                      >
                                        <Volume1 size={16} />
                                      </button>
                                      <button
                                        type="button"
                                        className="sonos-mini-btn play"
                                        aria-label={isPlaying ? `Pause ${room.name}` : `Play ${room.name}`}
                                        onClick={() => handleWidgetSonosToggle(msg.id, room)}
                                      >
                                        {isPlaying ? <Pause size={16} /> : <Play size={16} />}
                                      </button>
                                      <button
                                        type="button"
                                        className="sonos-mini-btn"
                                        aria-label={`Volume up on ${room.name}`}
                                        onClick={() => handleWidgetSonosVolume(msg.id, room, 2)}
                                      >
                                        <Volume2 size={16} />
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          );
                        }

                        if (widget.type === 'calendar' && widget.events?.length > 0) {
                          return (
                            <div key={`wc-${wIdx}`} className="gemini-widget-card">
                              <div className="gemini-widget-head">
                                <CalendarDays size={15} className="gemini-sparkle-icon" />
                                <span>Calendar</span>
                              </div>
                              <div className="gemini-cal-list">
                                {widget.events.map((ev, eIdx) => {
                                  const dt = parseEventDate(ev.startTime);
                                  const cKey = colorKeyFromHex(ev.color);
                                  return (
                                    <div key={eIdx} className={`gemini-cal-item bar-${cKey} tint-${cKey}`}>
                                      <div className="gemini-cal-title">{ev.title}</div>
                                      <div className="gemini-cal-meta">
                                        {dt ? formatShortDate(dt) : ''} · {formatEventTime(ev, '24h')}
                                        {ev.who ? ` · ${ev.who}` : ''}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        }

                        return null;
                      })}
                    </div>
                  )}

                  <div className="gemini-bubble-footer">
                    <div className="gemini-bubble-meta">
                      {msg.model && <span className="gemini-model-tag">{modelLabel(msg.model)}</span>}
                      <span>{msg.ts}</span>
                    </div>

                    {jumpTabs.length > 0 && onNavigate && (
                      <div className="gemini-jump-row">
                        {jumpTabs.map((tabId) => (
                          <button
                            key={tabId}
                            type="button"
                            className="gemini-jump-btn"
                            onClick={() => onNavigate(tabId)}
                          >
                            <span>Open {TAB_LABELS[tabId]}</span>
                            <ArrowUpRight size={14} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
