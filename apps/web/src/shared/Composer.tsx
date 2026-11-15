import { useRef, useState, type KeyboardEvent } from 'react';
import { MAX_MESSAGE_LENGTH } from '@alexagent/protocol';

type Props = {
  running: boolean;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  onSend: (text: string) => void;
  onStop: () => void;
  autoFocus?: boolean;
};

/** Message box: Enter sends, Shift+Enter adds a line (Q6). Send turns into Stop while working. */
export function Composer({
  running,
  disabled,
  placeholder,
  className,
  onSend,
  onStop,
  autoFocus,
}: Props) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const submit = () => {
    const t = text.trim();
    if (!t || disabled) return;
    onSend(t);
    setText('');
    ref.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
    if (e.key === 'Escape' && running) onStop();
  };
  return (
    <form
      className={`composer ${className ?? ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={ref}
        value={text}
        rows={1}
        maxLength={MAX_MESSAGE_LENGTH}
        placeholder={
          placeholder ??
          (running ? 'Agent is working. Your message will wait its turn.' : 'Message the agent')
        }
        aria-label="Message"
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="composer-actions">
        {running && (
          <button type="button" className="btn-stop" onClick={onStop} title="Stop (Esc)">
            Stop
          </button>
        )}
        {!running && (
          <button
            type="submit"
            className="btn-send"
            aria-label="Send"
            disabled={!text.trim() || disabled}
          >
            <span aria-hidden>↑</span>
          </button>
        )}
      </div>
    </form>
  );
}
