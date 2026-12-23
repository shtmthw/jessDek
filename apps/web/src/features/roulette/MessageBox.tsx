import { ArrowUp } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { isTouchDevice } from '@/lib/media';
import { spring } from '@/lib/motion';
import type { SendResult } from './live';

/** The same limit the other browser applies to what it receives (session.ts). */
const MAX_LENGTH = 500;
const COUNTER_AT = 100;

/**
 * Roulette's message box: text only, and nothing typed here is kept as a draft. (The app's Composer
 * brings photos, replies and saved drafts, none of which belong in a chat with a stranger.)
 */
export function MessageBox({
  onSend,
  onTyping,
  before,
}: {
  onSend: (text: string) => SendResult;
  onTyping: () => void;
  /** Buttons at the start of the box. */
  before?: ReactNode;
}) {
  const [value, setValue] = useState('');
  const [slow, setSlow] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const canSend = value.trim().length > 0;
  const remaining = MAX_LENGTH - value.length;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [value]);

  useEffect(() => {
    if (!isTouchDevice()) ref.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!slow) return;
    const t = setTimeout(() => setSlow(false), 3000);
    return () => clearTimeout(t);
  }, [slow]);

  function submit() {
    const text = value.trim();
    if (!text) return;
    // What couldn't be sent stays in the box.
    const result = onSend(text);
    setSlow(result === 'too-fast');
    if (result === 'sent') setValue('');
    ref.current?.focus();
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="chat-column shrink-0 bg-background pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1.5 md:pb-4"
    >
      {slow ? (
        <p role="status" className="px-3 pb-1.5 text-xs text-muted-foreground">
          That’s a lot at once. Give it a few seconds.
        </p>
      ) : null}
      <div
        className={cn(
          'flex w-full items-end gap-1 rounded-[1.5rem] border border-border bg-background p-1 shadow-sm',
          'transition-[border-color,box-shadow] duration-200 ease-out-quint',
          'focus-within:border-brand-text/45 focus-within:shadow-[0_0_0_4px_color-mix(in_srgb,var(--brand)_12%,transparent)]',
        )}
      >
        {before}
        <textarea
          ref={ref}
          value={value}
          rows={1}
          maxLength={MAX_LENGTH}
          placeholder="Say something"
          aria-label="Message"
          enterKeyHint="send"
          autoComplete="off"
          onChange={(e) => {
            setValue(e.target.value);
            if (e.target.value) onTyping();
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || isTouchDevice())
              return;
            e.preventDefault();
            submit();
          }}
          className={cn(
            'max-h-32 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-base leading-6 outline-none focus-visible:outline-none md:min-h-9 md:py-1.5 md:text-[15px]',
            before ? 'pl-1' : 'pl-3',
          )}
        />
        {remaining <= COUNTER_AT ? (
          <span
            aria-live="polite"
            className={cn(
              'tabular self-center text-xs',
              remaining < 25 ? 'font-medium text-danger' : 'text-muted-foreground',
            )}
          >
            {remaining}
          </span>
        ) : null}
        <motion.button
          type="submit"
          aria-label="Send message"
          title="Send (Enter)"
          disabled={!canSend}
          className={cn(
            'inline-flex size-11 shrink-0 items-center justify-center rounded-full transition-colors duration-200 md:size-9',
            canSend ? 'bg-brand text-brand-foreground' : 'bg-muted text-muted-foreground',
          )}
          whileTap={canSend ? { scale: 0.9 } : undefined}
          transition={spring.pop}
        >
          <ArrowUp className="size-[18px]" strokeWidth={2.4} aria-hidden />
        </motion.button>
      </div>
    </form>
  );
}
