import { useState } from 'react';
import { Button } from '@/components/Button';
import { Dialog } from '@/components/Dialog';
import { Switch } from '@/components/Switch';
import { cn } from '@/lib/cn';
import { REPORT_LINES, type Line, type Live } from './live';

/** What the server takes (apps/server/src/services/reports.ts), in words. */
const REASONS = [
  ['sexual', 'Sexual content'],
  ['minor', 'Seems under 18'],
  ['threats', 'Threats or harassment'],
  ['spam', 'Spam or scam'],
  ['other', 'Something else'],
] as const;

export function ReportDialog({
  open,
  onOpenChange,
  live,
  name,
  lines,
  chatting,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  live: Live;
  /** The random name they had. */
  name: string;
  /** What would be sent along: this browser's copy of the last messages. */
  lines: readonly Line[];
  /** The chat is still on: reporting ends it. */
  chatting: boolean;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Report ${name}`}
      description={
        chatting ? 'This ends the chat. They only see that you left.' : 'They won’t be told.'
      }
    >
      {/* Mounted only while it's open, so each time starts with nothing chosen. */}
      <ReportForm live={live} lines={lines} onDone={() => onOpenChange(false)} />
    </Dialog>
  );
}

function ReportForm({
  live,
  lines,
  onDone,
}: {
  live: Live;
  lines: readonly Line[];
  onDone: () => void;
}) {
  const [reason, setReason] = useState<string | null>(null);
  const [withLines, setWithLines] = useState(true);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!reason) return;
        void live.report(reason, withLines && lines.length > 0);
        onDone();
      }}
    >
      <fieldset>
        <legend className="sr-only">What happened?</legend>
        <div className="space-y-1.5">
          {REASONS.map(([id, label]) => (
            <label
              key={id}
              className={cn(
                'flex min-h-11 cursor-pointer select-none items-center gap-3 rounded-xl border px-3.5 py-2.5 text-[15px] transition-colors',
                reason === id ? 'border-brand bg-brand/5' : 'border-border hover:bg-muted/60',
              )}
            >
              <input
                type="radio"
                name="reason"
                value={id}
                checked={reason === id}
                onChange={() => setReason(id)}
                className="size-4 accent-[var(--brand)]"
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>

      {lines.length > 0 ? (
        <div className="mt-4 rounded-xl border border-border">
          <div className="flex items-center gap-3 px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <p id="report-lines" className="text-sm font-medium">
                {lines.length === 1
                  ? 'Send the last message'
                  : `Send the last ${lines.length} messages`}
              </p>
              <p id="report-lines-hint" className="mt-0.5 text-xs text-muted-foreground">
                They go to whoever runs this site, who can read them, and are deleted after 30 days.
              </p>
            </div>
            <Switch
              checked={withLines}
              onChange={setWithLines}
              aria-labelledby="report-lines"
              aria-describedby="report-lines-hint"
            />
          </div>
          {withLines ? (
            <ol
              aria-label="Messages that will be sent"
              className="max-h-40 space-y-1 overflow-y-auto border-t border-border px-3.5 py-3 text-sm"
            >
              {lines.slice(-REPORT_LINES).map((line) => (
                <li key={line.id} dir="auto" className="overflow-clip break-words">
                  <span className="font-medium text-muted-foreground">
                    {line.mine ? 'You' : 'Them'}:
                  </span>{' '}
                  {line.text}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}

      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="danger" disabled={!reason}>
          Send report
        </Button>
      </div>
    </form>
  );
}
