import { AnimatePresence, motion } from 'motion/react';
import { memo, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { spring } from '@/lib/motion';
import { bubbleCorners } from '../chat/bubbleStyle';
import { TypingBubble } from '../chat/TypingBubble';
import type { Line } from './live';

const NEAR_BOTTOM_PX = 120;

/**
 * What was said in this chat. Plain text only: a stranger's links aren't made clickable. Nothing here
 * comes from, or goes to, anything but this page's memory.
 */
export function Lines({
  lines,
  typing,
  intro,
  children,
}: {
  lines: readonly Line[];
  typing: boolean;
  /** Above the first message. */
  intro: ReactNode;
  /** Below the last one (a game invite). */
  children?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  // Your own message always comes into view; theirs only if you were reading the end.
  const last = lines.at(-1);
  useLayoutEffect(() => {
    if (last?.mine) atBottom.current = true;
    if (atBottom.current) toBottom();
  }, [last]);
  // The typing bubble, an invite, a board opening above or the keyboard: the end stays put.
  useEffect(() => {
    const [el, inner] = [scroller.current, content.current];
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) toBottom();
    });
    observer.observe(el);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={scroller}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
      }}
    >
      <div ref={content} className="chat-column flex min-h-full flex-col justify-end pb-3 pt-6">
        {intro}
        <div role="log" aria-live="polite" aria-label="Messages">
          {lines.map((line, i) => (
            <Bubble
              key={line.id}
              text={line.text}
              mine={line.mine}
              first={lines[i - 1]?.mine !== line.mine}
              last={lines[i + 1]?.mine !== line.mine}
            />
          ))}
        </div>
        <AnimatePresence>
          {typing ? <TypingBubble key="typing" typers={[]} group={false} /> : null}
        </AnimatePresence>
        {children}
      </div>
    </div>
  );
}

const Bubble = memo(function Bubble({
  text,
  mine,
  first,
  last,
}: {
  text: string;
  mine: boolean;
  first: boolean;
  last: boolean;
}) {
  return (
    <motion.div
      className={cn('flex', mine ? 'justify-end' : 'justify-start', first ? 'mt-3' : 'mt-0.5')}
      style={{ transformOrigin: mine ? '100% 100%' : '0% 100%' }}
      initial={{ opacity: 0, y: mine ? 16 : 10, scale: mine ? 0.92 : 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={mine ? spring.send : spring.soft}
    >
      <p
        data-bubble
        dir="auto"
        className={cn(
          // Clipped, so stacked accents can't be drawn over the rest of the page.
          'w-fit max-w-[85%] overflow-clip whitespace-pre-wrap break-words px-3.5 py-2 text-[15px] leading-[1.42] md:max-w-[75%] md:px-4',
          mine ? 'bg-mine text-mine-foreground' : 'bg-bubble text-bubble-foreground',
          bubbleCorners(mine, first, last),
        )}
      >
        <span className="sr-only">{mine ? 'You: ' : 'Them: '}</span>
        {text}
      </p>
    </motion.div>
  );
});
