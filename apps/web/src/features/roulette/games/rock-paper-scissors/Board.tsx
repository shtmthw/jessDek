import { PickButtons } from '../PickButtons';
import type { BoardProps } from '../types';
import { roundWinner, RPS_PICKS, score } from './rules';

const LOOK: Record<string, { emoji: string; label: string }> = {
  rock: { emoji: '✊', label: 'Rock' },
  paper: { emoji: '✋', label: 'Paper' },
  scissors: { emoji: '✌️', label: 'Scissors' },
};

export function RpsBoard({ playing, seat, them, onPick }: BoardProps) {
  const other = seat === 'a' ? 'b' : 'a';
  const points = score(playing.rounds);
  const last = playing.rounds.at(-1);
  const won = last ? roundWinner(last) : null;
  return (
    <div className="mx-auto w-full max-w-sm">
      <p className="tabular text-center text-sm font-medium" aria-label="Score">
        You {points[seat]} – {points[other]} {them}
      </p>
      <p role="status" className="mb-3 mt-1 min-h-6 text-center text-[15px]">
        {last ? (
          <>
            <span aria-hidden>
              {LOOK[last[seat]]!.emoji} {LOOK[last[other]]!.emoji}{' '}
            </span>
            {won === 'draw'
              ? `You both picked ${LOOK[last[seat]]!.label.toLowerCase()}`
              : `${LOOK[last[won === seat ? seat : other]]!.label} beats ${LOOK[last[won === seat ? other : seat]]!.label.toLowerCase()}: ${won === seat ? 'your point' : 'their point'}`}
          </>
        ) : null}
      </p>
      {playing.over ? null : (
        <PickButtons
          className="grid-cols-3"
          picked={playing.picked}
          disabled={false}
          onPick={onPick}
          options={RPS_PICKS.map((id) => ({
            id,
            label: LOOK[id]!.label,
            show: (
              <span aria-hidden className="text-3xl leading-none">
                {LOOK[id]!.emoji}
              </span>
            ),
          }))}
        />
      )}
    </div>
  );
}
