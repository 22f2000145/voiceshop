// Conversation bubbles, shared by the billing screen and report questions.
import { useEffect, useRef } from 'react';

export interface ChatMessage { who: 'you' | 'app'; text: string }

export function Chat({ messages, live, thinking }: { messages: ChatMessage[]; live?: string; thinking?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [messages, live, thinking]);
  if (!messages.length && !live && !thinking) return null;
  return (
    <div className="chat" ref={box} role="log" aria-live="polite" aria-label="Baatcheet" tabIndex={0}>
      {messages.map((m, i) => <div key={i} className={`bubble from-${m.who}`}>{m.text}</div>)}
      {live && <div className="bubble from-you live" aria-hidden>{live}…</div>}
      {thinking && <div className="bubble from-app live">AI soch raha hai…</div>}
    </div>
  );
}
