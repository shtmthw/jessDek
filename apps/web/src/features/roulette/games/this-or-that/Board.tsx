import { useMemo } from 'react';
import { cn } from '@/lib/cn';
import { PickButtons } from '../PickButtons';
import type { BoardProps } from '../types';
import { matched, QUESTIONS_PER_GAME, questionsFor } from './rules';

export function ThisOrThatBoard({ playing, seat, them, onPick }: BoardProps) {
  const questions = useMemo(() => questionsFor(playing.id), [playing.id]);
  const other = seat === 'a' ? 'b' : 'a';
  const { rounds } = playing;
  const question = questions[rounds.length];
  const last = rounds.at(-1);
  const lastQuestion = questions[rounds.length - 1];

  return (
    <div className="mx-auto w-full max-w-sm">
      {/* One dot a question: filled where you agreed. */}
      <p className="flex justify-center gap-1.5" aria-hidden>
        {questions.map((_, i) => {
          const round = rounds[i];
          return (
            <span
              key={i}
              className={cn(
                'size-2 rounded-full transition-colors',
                !round ? 'bg-border' : round.a === round.b ? 'bg-brand' : 'bg-muted-foreground/40',
              )}
            />
          );
        })}
      </p>
      <p role="status" className="mb-3 mt-2 min-h-6 text-center text-[15px]">
        {last && lastQuestion
          ? last.a === last.b
            ? `You both said ${lastQuestion[Number(last.a)]}`
            : `You said ${lastQuestion[Number(last[seat])]}, they said ${lastQuestion[Number(last[other])]}`
          : `Question 1 of ${QUESTIONS_PER_GAME}`}
      </p>
      {question && !playing.over ? (
        <PickButtons
          className="grid-cols-2"
          picked={playing.picked}
          disabled={false}
          onPick={onPick}
          options={question.map((label, i) => ({ id: String(i), label, show: label }))}
        />
      ) : playing.over === 'done' ? (
        <p className="pb-1 text-center text-lg font-semibold tracking-tight">
          {matched(rounds)} of {QUESTIONS_PER_GAME} in common with {them}
        </p>
      ) : null}
    </div>
  );
}
