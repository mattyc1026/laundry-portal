import { useMemo, useState } from 'react';
import Segmented from '../ui/Segmented.jsx';
import Icon from '../ui/Icon.jsx';
import Avatar from '../ui/Avatar.jsx';
import PinField from '../ui/PinField.jsx';
import { formatTimestamp } from '../lib/date.js';
import { activeGroups, findGroup, groupForUser, TOWEL_MODES } from '../lib/schedule.js';
import {
  ADMIN_USER,
  clearLog,
  createGroup,
  createUser,
  deleteUser,
  dismantleGroup,
  setGroupDay,
  setGroupTowels,
  setUserGroup,
  updateGroup,
  userLabel,
} from '../lib/store.js';
import { haptic } from '../lib/haptics.js';

const TABS = [
  { value: 'people', label: 'Users' },
  { value: 'groups', label: 'Groups' },
  { value: 'history', label: 'History' },
];

const DOW_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const COLOR_SWATCHES = [
  '#ff375f', '#ff9f0a', '#c8b400', '#30d158',
  '#00b8c4', '#0a84ff', '#5e5ce6', '#bf5af2',
];

/** Which weekday, if any, a group currently auto books. */
function dayFor(state, groupId) {
  const i = state.rotation.findIndex((g) => g === groupId);
  return i >= 0 ? i : null;
}

const ACTION_LABEL = {
  book: 'Booked',
  replace: 'Took time',
  swap: 'Swapped',
  remove: 'Removed a booking',
  edit: 'Edited a booking',
  block: 'Blocked a day',
  unblock: 'Unblocked a day',
  reset: 'Restored a day',
  signup: 'Registered',
  signin: 'Signed in',
  'pin-reset': 'Reset a PIN',
  'clear-log': 'Cleared history',
  'request': 'Sent a time request',
  'request-approve': 'Approved part of a request',
  'request-approved': 'Approved a request',
  'request-declined': 'Declined a request',
  'request-cancelled': 'Withdrew a request',
  'request-extend': 'Request widened',
  'request-auto': 'Request auto-approved',
  'request-dropped': 'Request dropped',
  'user-create': 'Added a user',
  'user-delete': 'Deleted a user',
  'towels-on': 'Turned towels on',
  'towels-off': 'Turned towels off',
  'group-create': 'Created a group',
  'group-edit': 'Edited a group',
  'group-day': 'Changed a recurring day',
  'group-towels': 'Changed group towel duty',
  'group-member': 'Moved someone between groups',
  'group-dismantle': 'Dismantled a group',
};

/**
 * Oversight for matthewc. Schedule changes, including the admin's full
 * control over everyone's bookings and towels, happen from the day itself.
 */
export default function AdminScreen({ state, viewer, dispatch, push }) {
  const [tab, setTab] = useState('people');
  const [confirmClear, setConfirmClear] = useState(false);

  const registered = useMemo(() => state.users.filter((u) => u.pin), [state.users]);
  const pending = useMemo(() => state.users.filter((u) => !u.pin), [state.users]);

  return (
    <div className="screen">
      <div className="page-head">
        <h1 className="page-title">Admin</h1>
      </div>

      <div className="stat-grid">
        <div className="stat">
          <div className="stat__value">{registered.length}</div>
          <div className="stat__label">Registered</div>
        </div>
        <div className="stat">
          <div className="stat__value">{state.log.length}</div>
          <div className="stat__label">Logged actions</div>
        </div>
      </div>

      <Segmented options={TABS} value={tab} onChange={setTab} label="Admin sections" />

      {tab === 'people' ? (
        <UsersPanel state={state} viewer={viewer} dispatch={dispatch} push={push} registered={registered} pending={pending} />
      ) : null}

      {tab === 'groups' ? (
        <GroupsPanel state={state} viewer={viewer} dispatch={dispatch} push={push} />
      ) : null}

      {tab === 'history' ? (
        <div style={{ marginTop: 18 }}>
          <div className="section-head">
            <h2 className="section-title">Activity</h2>
            {state.log.length > 0 ? (
              confirmClear ? (
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn--danger btn--sm pressable"
                    onClick={() => {
                      const r = dispatch((s) => clearLog(s, viewer.id));
                      push(r.message, r.type);
                      haptic('warning');
                      setConfirmClear(false);
                    }}
                  >
                    Confirm
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm pressable"
                    onClick={() => setConfirmClear(false)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm pressable"
                  onClick={() => setConfirmClear(true)}
                >
                  <Icon name="trash" size={14} />
                  Clear
                </button>
              )
            ) : null}
          </div>

          {state.log.length === 0 ? (
            <div className="empty">
              <span className="empty__icon"><Icon name="history" size={22} /></span>
              <p className="empty__title">Nothing logged yet</p>
              <p className="empty__text">Bookings, swaps and blocks will appear here.</p>
            </div>
          ) : (
            <div className="rows history-scroll" tabIndex={0} aria-label="Activity history">
              {state.log.map((entry) => (
                <div className="logline" key={entry.id}>
                  <span className="logline__dot" />
                  <div className="logline__body">
                    <div className="logline__top">
                      <strong>{entry.actorId === 'system' ? 'Automatic' : userLabel(state, entry.actorId)}</strong>{' '}
                      {(ACTION_LABEL[entry.action] || entry.action).toLowerCase()}
                    </div>
                    <div className="logline__meta">
                      {entry.detail} · {formatTimestamp(entry.at)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Everything the admin can control about how a group shows up on the
 * calendar: its name, colour, recurring weekday, towel duty, and members.
 * Dismantling a group here never touches any booking already on the
 * calendar, only the recurring day going forward.
 */
/**
 * Everyone with a claimed username, plus anyone still reserved but not yet
 * signed up. The admin can add a person directly, with a username and PIN
 * already set, or remove anyone except their own account.
 */
function UsersPanel({ state, viewer, dispatch, push, registered, pending }) {
  const [creating, setCreating] = useState(false);

  function run(action) {
    const r = dispatch((s) => action(s, viewer.id));
    push(r.message, r.type);
    haptic(r.ok === false ? 'warning' : 'light');
    return r;
  }

  return (
    <div style={{ marginTop: 18 }}>
      <div className="section-head">
        <h2 className="section-title">Signed up</h2>
        <button
          type="button"
          className="btn btn--ghost btn--sm pressable"
          onClick={() => setCreating((v) => !v)}
        >
          <Icon name="plus" size={14} />
          New user
        </button>
      </div>

      {creating ? (
        <NewUserForm
          onCancel={() => setCreating(false)}
          onCreate={(fields) => {
            const r = run((s, actorId) => createUser(s, fields, actorId));
            if (r.ok !== false) setCreating(false);
          }}
        />
      ) : null}

      <div className="rows">
        {registered.map((user) => (
          <UserRow key={user.id} state={state} user={user} run={run} />
        ))}
      </div>

      {pending.length > 0 ? (
        <>
          <div className="section-head"><h2 className="section-title">Yet to sign up</h2></div>
          <div className="rows">
            {pending.map((user) => (
              <UserRow key={user.id} state={state} user={user} run={run} />
            ))}
          </div>
          <p className="field__hint" style={{ marginTop: 8 }}>
            These usernames are reserved. Each person claims theirs by registering.
          </p>
        </>
      ) : null}
    </div>
  );
}

function NewUserForm({ onCancel, onCreate }) {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [id, setId] = useState('');
  const [pin, setPin] = useState('');

  return (
    <div style={{ marginBottom: 14 }}>
      <div className="rows">
        <div className="row">
          <Icon name="user" size={17} />
          <span className="row__title row__label">First name</span>
          <input
            className="row__field"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            aria-label="First name"
          />
        </div>
        <div className="row">
          <Icon name="user" size={17} />
          <span className="row__title row__label">Last name</span>
          <input
            className="row__field"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            placeholder="Optional"
            aria-label="Last name"
          />
        </div>
        <div className="row">
          <Icon name="pencil" size={17} />
          <span className="row__title row__label">Username</span>
          <input
            className="row__field"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="e.g. gracec"
            aria-label="Username"
          />
        </div>
      </div>

      <div style={{ marginTop: 14 }}>
        <PinField label="PIN" value={pin} onChange={setPin} autoComplete="new-password" />
      </div>

      <div className="btn-row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn btn--primary btn--sm pressable"
          disabled={!firstName.trim() || !id.trim() || pin.length !== 4}
          onClick={() => onCreate({ id, firstName, lastName, pin })}
        >
          Create
        </button>
        <button type="button" className="btn btn--ghost btn--sm pressable" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** One row in either user list. The admin's own account has no delete
    pill; deleting it isn't allowed and would lock them out. */
function UserRow({ state, user, run }) {
  const [confirming, setConfirming] = useState(false);
  const group = groupForUser(state, user.id);
  const registered = Boolean(user.pin);
  const isSelf = user.id === ADMIN_USER;

  return (
    <div className="row">
      {registered ? (
        <Avatar name={userLabel(state, user.id)} color={group?.color} size="sm" />
      ) : (
        <Icon name="user" size={17} />
      )}
      <div className="row__body">
        <div className="row__title">{userLabel(state, user.id)}</div>
        <div className="row__sub">
          @{user.id}
          {registered
            ? group ? ` · shows as ${group.label}` : ' · not on the calendar'
            : ' · no PIN set yet'}
        </div>
      </div>
      {registered ? (
        <span className="bkg__time">{user.createdAt ? formatTimestamp(user.createdAt) : 'seeded'}</span>
      ) : null}

      {isSelf ? null : confirming ? (
        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn--danger btn--sm btn--pill pressable"
            onClick={() => {
              run((s, actorId) => deleteUser(s, user.id, actorId));
              setConfirming(false);
            }}
          >
            Confirm
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm btn--pill pressable"
            onClick={() => setConfirming(false)}
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn btn--danger btn--sm btn--pill pressable"
          aria-label={`Delete ${userLabel(state, user.id)}`}
          onClick={() => setConfirming(true)}
        >
          Delete
        </button>
      )}
    </div>
  );
}

function GroupsPanel({ state, viewer, dispatch, push }) {
  const groups = useMemo(() => activeGroups(state), [state]);
  const unassigned = useMemo(
    () => state.users.filter((u) => u.pin && !groupForUser(state, u.id)),
    [state]
  );
  const [creating, setCreating] = useState(false);

  function run(action) {
    const r = dispatch((s) => action(s, viewer.id));
    push(r.message, r.type);
    haptic(r.ok === false ? 'warning' : 'light');
    return r;
  }

  return (
    <div className="groups-panel" style={{ marginTop: 18 }}>
      <div className="section-head">
        <h2 className="section-title">Groups</h2>
        <button
          type="button"
          className="btn btn--ghost btn--sm pressable"
          onClick={() => setCreating((v) => !v)}
        >
          <Icon name="plus" size={14} />
          New group
        </button>
      </div>

      {creating ? (
        <NewGroupForm
          state={state}
          unassigned={unassigned}
          onCancel={() => setCreating(false)}
          onCreate={(fields) => {
            const r = run((s, actorId) => createGroup(s, fields, actorId));
            if (r.ok !== false) setCreating(false);
          }}
        />
      ) : null}

      <div className="rows">
        {groups.map((group) => (
          <GroupCard
            key={group.id}
            state={state}
            group={group}
            unassigned={unassigned}
            run={run}
          />
        ))}
      </div>

      {unassigned.length > 0 ? (
        <>
          <div className="section-head" style={{ marginTop: 18 }}>
            <h2 className="section-title">Not in a group</h2>
          </div>
          <p className="field__hint">
            {unassigned.map((u) => userLabel(state, u.id)).join(', ')} do not appear on the
            calendar until added to a group.
          </p>
        </>
      ) : null}
    </div>
  );
}

function NewGroupForm({ state, unassigned, onCancel, onCreate }) {
  const [label, setLabel] = useState('');
  const [color, setColor] = useState(COLOR_SWATCHES[0]);
  const [members, setMembers] = useState([]);

  return (
    <div style={{ marginBottom: 14 }}>
      <div className="rows">
        <div className="row">
          <Icon name="pencil" size={17} />
          <span className="row__title row__label">Name</span>
          <input
            className="row__field"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g. Scott + Starla + Michael"
            aria-label="Group name"
          />
        </div>
        <div className="row">
          <Icon name="square" size={17} />
          <span className="row__title row__label">Color</span>
          <ColorSwatches value={color} onChange={setColor} />
        </div>
      </div>

      <div className="section-head" style={{ marginTop: 14 }}>
        <h3 className="section-title">Members</h3>
      </div>
      {unassigned.length === 0 ? (
        <p className="field__hint">Everyone is already in a group.</p>
      ) : (
        <div className="rows">
          {unassigned.map((u) => (
            <label className="check-row row" key={u.id}>
              <input
                type="checkbox"
                checked={members.includes(u.id)}
                onChange={(e) =>
                  setMembers((prev) =>
                    e.target.checked ? [...prev, u.id] : prev.filter((m) => m !== u.id)
                  )
                }
              />
              {userLabel(state, u.id)}
            </label>
          ))}
        </div>
      )}

      <div className="btn-row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn btn--primary btn--sm pressable"
          disabled={!label.trim() || members.length === 0}
          onClick={() => onCreate({ label, color, members })}
        >
          Create
        </button>
        <button type="button" className="btn btn--ghost btn--sm pressable" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ColorSwatches({ value, onChange }) {
  return (
    <div className="row__swatches" role="group" aria-label="Color">
      {COLOR_SWATCHES.map((c) => (
        <button
          key={c}
          type="button"
          className="swatch pressable"
          aria-label={c}
          aria-pressed={value === c}
          onClick={() => onChange(c)}
          style={{
            background: c,
            border: value === c ? '2px solid var(--text)' : '2px solid transparent',
          }}
        />
      ))}
      <input
        type="color"
        className="swatch swatch--custom"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label="Custom color"
      />
    </div>
  );
}

function GroupCard({ state, group, unassigned, run }) {
  const [label, setLabel] = useState(group.label);
  const [confirmDismantle, setConfirmDismantle] = useState(false);
  const [addingMember, setAddingMember] = useState('');
  const day = dayFor(state, group.id);

  function saveLabelIfChanged() {
    const trimmed = label.trim();
    if (trimmed && trimmed !== group.label) {
      run((s, actorId) => updateGroup(s, group.id, { label: trimmed }, actorId));
    } else {
      setLabel(group.label);
    }
  }

  return (
    <div style={{ marginBottom: 14 }}>
      <div className="rows">
        <div className="row">
          <Icon name="pencil" size={17} />
          <span className="row__title row__label">Name</span>
          <input
            className="row__field"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onBlur={saveLabelIfChanged}
            aria-label="Group name"
          />
        </div>

        <div className="row">
          <Icon name="square" size={17} />
          <span className="row__title row__label">Color</span>
          <ColorSwatches
            value={group.color}
            onChange={(color) => run((s, actorId) => updateGroup(s, group.id, { color }, actorId))}
          />
        </div>

        <div className="row">
          <Icon name="calendar" size={17} />
          <span className="row__title row__label">Recurring day</span>
          <select
            className="row__field"
            value={day === null ? '' : String(day)}
            onChange={(e) => {
              const v = e.target.value;
              run((s, actorId) => setGroupDay(s, group.id, v === '' ? null : Number(v), actorId));
            }}
            aria-label="Recurring day"
          >
            <option value="">None</option>
            {DOW_LABELS.map((d, i) => (
              <option key={d} value={i}>{d}</option>
            ))}
          </select>
        </div>

        <div className="row">
          <Icon name="towel" size={17} />
          <span className="row__title row__label">Towel duty</span>
          <select
            className="row__field"
            value={group.towels}
            onChange={(e) =>
              run((s, actorId) => setGroupTowels(s, group.id, e.target.value, actorId))
            }
            aria-label="Towel duty"
          >
            {TOWEL_MODES.map((m) => (
              <option key={m.value} value={m.value}>{m.label}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="section-head" style={{ marginTop: 14 }}>
        <h3 className="section-title">Members</h3>
      </div>
      <div className="rows">
        {group.members.map((m) => (
          <div className="row" key={m}>
            <Avatar name={userLabel(state, m)} color={group.color} size="sm" />
            <div className="row__body">
              <div className="row__title">{userLabel(state, m)}</div>
            </div>
            <button
              type="button"
              className="iconbtn pressable"
              aria-label={`Remove ${userLabel(state, m)} from ${group.label}`}
              onClick={() => run((s, actorId) => setUserGroup(s, m, null, actorId))}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        ))}

        {unassigned.length > 0 ? (
          <div className="row">
            <Icon name="plus" size={17} />
            <select
              className="row__field"
              value={addingMember}
              onChange={(e) => setAddingMember(e.target.value)}
              aria-label={`Add someone to ${group.label}`}
              style={{ textAlign: 'left' }}
            >
              <option value="">Add someone…</option>
              {unassigned.map((u) => (
                <option key={u.id} value={u.id}>{userLabel(state, u.id)}</option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn--secondary btn--sm pressable"
              disabled={!addingMember}
              onClick={() => {
                run((s, actorId) => setUserGroup(s, addingMember, group.id, actorId));
                setAddingMember('');
              }}
            >
              Add
            </button>
          </div>
        ) : null}
      </div>

      <div className="btn-row" style={{ marginTop: 12 }}>
        {confirmDismantle ? (
          <>
            <button
              type="button"
              className="btn btn--danger btn--sm pressable"
              onClick={() => {
                run((s, actorId) => dismantleGroup(s, group.id, actorId));
                setConfirmDismantle(false);
              }}
            >
              Confirm dismantle
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm pressable"
              onClick={() => setConfirmDismantle(false)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--ghost btn--sm pressable"
            onClick={() => setConfirmDismantle(true)}
          >
            <Icon name="trash" size={14} />
            Dismantle group
          </button>
        )}
      </div>
      <p className="field__hint">
        Dismantling removes this group's recurring day and members only. Bookings already on the
        calendar are not changed.
      </p>
    </div>
  );
}
