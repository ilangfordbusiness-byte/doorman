import { useState, useEffect, useRef } from "react";
import { api } from "@/api/data";
import { Send, MessageCircle } from "lucide-react";
import UserAvatar from "./UserAvatar";
import Avatar from "./Avatar";
import SafetyActions from "./SafetyActions";

// One-way channel: the host and accepted co-hosts post, everyone on the
// guestlist reads. RLS enforces it; `canPost` only decides what to render.
export default function EventChat({ eventId, user, canPost = false, hostIsBusiness = false, businessName = "", businessPicture = "" }) {
  const canSend = canPost;
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [blocked, setBlocked] = useState(() => new Set());
  const [selectedId, setSelectedId] = useState(null);
  const listRef = useRef(null);

  // The list query already drops blocked senders; realtime inserts do not go
  // through it, so the rendered list is filtered against this set too.
  useEffect(() => {
    api.safety.blockedIds().then(setBlocked).catch(() => {});
  }, [eventId]);

  useEffect(() => {
    // Load the NEWEST 100 (descending), then reverse to oldest-first for the
    // scroll-to-bottom display. Sorting ascending with a limit would instead
    // return the oldest 100 and hide all recent history once a chat passes 100.
    api.entities.EventMessage.filter({ event_id: eventId }, "-created_date", 100)
      .then((rows) => setMessages(rows.slice().reverse()));

    const unsub = api.entities.EventMessage.subscribe((event) => {
      if (event.data?.event_id !== eventId) return;
      if (event.type === "create") {
        setMessages((prev) => (prev.some((m) => m.id === event.data.id) ? prev : [...prev, event.data]));
      }
    }, `event_id=eq.${eventId}`);
    return unsub;
  }, [eventId]);

  // Scroll only the message list. scrollIntoView would also scroll the page
  // down to the chat every time the event page opens.
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
  }, [messages]);

  const visible = messages.filter((m) => !blocked.has(m.sender_id));

  async function handleSend() {
    if (!text.trim() || sending || !canSend) return;
    setSending(true);
    await api.entities.EventMessage.create({
      event_id: eventId,
      sender_email: user.email,
      sender_name: user.full_name,
      sender_picture: user.profile_picture || "",
      text: text.trim(),
    });
    setText("");
    setSending(false);
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <MessageCircle className="w-4 h-4 text-primary" />
        <h3 className="font-heading font-semibold text-sm">Event Chat</h3>
        <span className="text-xs text-muted-foreground">
          {canPost ? "(host)" : "(host-only · read only)"}
        </span>
      </div>

      <div className="bg-secondary/30 rounded-2xl border border-border/50 flex flex-col" style={{ height: 320 }}>
        {/* Messages */}
        <div ref={listRef} className="flex-1 overflow-y-auto p-3 space-y-2">
          {visible.length === 0 && (
            <div className="flex items-center justify-center h-full">
              <p className="text-xs text-muted-foreground">No messages yet — start the conversation!</p>
            </div>
          )}
          {visible.map((msg) => {
            const isMe = msg.sender_email === user.email;
            // Host messages on a business-hosted event show the business identity.
            const asBusiness = msg.is_host && hostIsBusiness;
            const displayName = asBusiness ? businessName : (msg.sender_name || msg.sender_email);
            return (
              <div key={msg.id} className={`flex gap-2 ${isMe ? "flex-row-reverse" : "flex-row"}`}>
                {asBusiness ? (
                  <Avatar kind="business" src={businessPicture} name={businessName} size="w-7 h-7" textClass="text-xs" />
                ) : (
                  <UserAvatar email={msg.sender_email} fallbackSrc={msg.sender_picture} name={msg.sender_name || msg.sender_email} size="w-7 h-7" textClass="text-xs" />
                )}
                <div className={`max-w-[70%] ${isMe ? "items-end" : "items-start"} flex flex-col gap-0.5`}>
                  <div className="flex items-center gap-1.5">
                    <span className={`text-[10px] text-muted-foreground ${isMe ? "order-last" : ""}`}>
                      {displayName}
                    </span>
                    {msg.is_host && (
                      <span className="text-[9px] bg-primary/20 text-primary px-1.5 py-0.5 rounded-full font-semibold">Host</span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={isMe}
                    onClick={() => setSelectedId(selectedId === msg.id ? null : msg.id)}
                    className={`text-left px-3 py-2 rounded-2xl text-sm leading-snug ${
                      isMe
                        ? "bg-primary text-primary-foreground rounded-tr-sm"
                        : "bg-secondary text-foreground rounded-tl-sm"
                    }`}
                  >
                    {msg.text}
                  </button>
                  {!isMe && selectedId === msg.id && (
                    <SafetyActions
                      target={{ type: "message", message_id: msg.id }}
                      userId={msg.sender_id}
                      userName={displayName}
                      onBlocked={() => setBlocked((prev) => new Set(prev).add(msg.sender_id))}
                      compact
                      className="justify-start pt-0.5"
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Input */}
        <div className="p-2 border-t border-border/50 flex gap-2">
          {canSend ? (
            <>
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && handleSend()}
                placeholder="Message guests..."
                className="flex-1 h-9 px-3 text-sm bg-secondary/50 border border-border rounded-xl text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <button
                onClick={handleSend}
                disabled={sending || !text.trim()}
                className="w-9 h-9 rounded-xl bg-primary flex items-center justify-center disabled:opacity-40 transition-opacity"
              >
                <Send className="w-4 h-4 text-primary-foreground" />
              </button>
            </>
          ) : (
            <p className="text-xs text-muted-foreground text-center py-2 flex-1">
              Only the host can send messages here. Tap a message to report it.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}