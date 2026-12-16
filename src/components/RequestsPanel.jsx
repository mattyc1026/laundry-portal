import Icon from '../ui/Icon.jsx';
import { formatShortDate } from '../lib/date.js';
import { formatSlot } from '../lib/time.js';
import { groupForUser, groupLabel } from '../lib/schedule.js';
import {
  canAnswerRequest,
  canWithdrawRequest,
  cancelRequest,
  pendingTargets,
  respondToRequest,
  userLabel,
} from '../lib/store.js';
import { haptic } from '../lib/haptics.js';

/**
 * One pending request, with Approve and Decline for whoever has to answer
 * it and Withdraw for whoever sent it. Used on the calendar and in a day.
 */
export function RequestRow({ state, request, viewer, dispatch, push, showDate = true }) {
  const answer = canAnswerRequest(state, request, viewer.id);
  const withdraw = canWithdrawRequest(state, request, viewer.id);
  const fromMe = request.requesterId === viewer.id || groupForUser(state, viewer.id)?.id === request.groupId;
  const forOther = fromMe && groupForUser(state, viewer.id)?.id !== request.groupId;
  const waiting = pendingTargets(request).map((t) => groupLabel(state, t));

  function run(mutator) {
    const result = dispatch(mutator);
    push(result.message, result.type);
    haptic(result.ok ? 'success' : 'error');
  }

  const removal = request.kind === 'remove';
  const owner = groupLabel(state, request.targets[0]);
  const when = showDate ? formatShortDate(request.key) : 'this time';
  const title = removal
    ? fromMe
      ? `Remove ${owner} · ${when}`
      : `${userLabel(state, request.requesterId)} asks you to come off ${when}`
    : fromMe
      ? `${showDate ? `${formatShortDate(request.key)} · ` : ''}${formatSlot(request)}`
      : `${userLabel(state, request.requesterId)} wants ${when}`;

  const details = [];
  if (!fromMe || removal) details.push(formatSlot(request));
  if (forOther) details.push(`for ${groupLabel(state, request.groupId)}`);
  if (request.mode === 'swap' && request.swapKey) details.push(`offers ${formatShortDate(request.swapKey)}`);
  if (fromMe || !answer) details.push(`waiting on ${waiting.join(' and ')}`);

  return (
    <div className="row" style={{ flexWrap: 'wrap', rowGap: 8 }}>
      <Icon name={removal ? 'trash' : request.mode === 'swap' ? 'swap' : 'inbox'} size={17} />
      <div className="row__body" style={{ minWidth: 140 }}>
        <div className="row__title">{title}</div>
        <div className="row__sub">{details.join(' · ')}</div>
        {request.note ? (
          <div className="row__sub" style={{ fontStyle: 'italic' }}>&ldquo;{request.note}&rdquo;</div>
        ) : null}
      </div>
      <div style={{ display: 'flex', gap: 6, flexShrink: 0, marginLeft: 'auto' }}>
        {answer ? (
          <>
            <button
              type="button"
              className="btn btn--primary btn--sm btn--pill pressable"
              onClick={() => run((s) => respondToRequest(s, request.id, true, viewer.id))}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn--danger btn--sm btn--pill pressable"
              onClick={() => run((s) => respondToRequest(s, request.id, false, viewer.id))}
            >
              Decline
            </button>
          </>
        ) : null}
        {withdraw && !answer ? (
          <button
            type="button"
            className="btn btn--ghost btn--sm btn--pill pressable"
            onClick={() => run((s) => cancelRequest(s, request.id, viewer.id))}
          >
            Withdraw
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Top of the calendar: requests waiting on the signed-in person, then the
 * ones they sent that are still waiting. Hidden when there are none.
 */
export default function RequestsPanel({ state, viewer, dispatch, push }) {
  const mine = groupForUser(state, viewer.id)?.id;
  const incoming = state.requests.filter(
    (r) => mine && r.requesterId !== viewer.id && r.groupId !== mine && pendingTargets(r).includes(mine)
  );
  const outgoing = state.requests.filter((r) => r.requesterId === viewer.id || (mine && r.groupId === mine));
  if (incoming.length === 0 && outgoing.length === 0) return null;

  return (
    <div style={{ marginBottom: 16 }}>
      {incoming.length > 0 ? (
        <>
          <div className="section-head">
            <h2 className="section-title">Requests for you</h2>
          </div>
          <div className="rows" style={{ marginBottom: 12 }}>
            {incoming.map((r) => (
              <RequestRow key={r.id} state={state} request={r} viewer={viewer} dispatch={dispatch} push={push} />
            ))}
          </div>
        </>
      ) : null}
      {outgoing.length > 0 ? (
        <>
          <div className="section-head">
            <h2 className="section-title">Your requests</h2>
          </div>
          <div className="rows">
            {outgoing.map((r) => (
              <RequestRow key={r.id} state={state} request={r} viewer={viewer} dispatch={dispatch} push={push} />
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
