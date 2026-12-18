import React, { useMemo, useState } from 'react';
import { Check, Gift, Plus, Settings2, Star, Trash2 } from 'lucide-react';
import { api } from '../api';
import { colorKeyFromHex } from '../utils';
import { ConfirmModal, Modal } from './Modal';

const ROUTINES = [
  { id: 'all', label: 'All Routines' },
  { id: 'morning', label: 'Morning' },
  { id: 'after-school', label: 'After-School' },
  { id: 'bedtime', label: 'Bedtime' },
];

export function ChoresView({
  members,
  chores,
  rewards,
  redemptions,
  isParent = true,
  onRefresh,
  onOptimisticToggleChore,
  onToast,
  onError,
}) {
  const [routine, setRoutine] = useState('all');
  const [manageMode, setManageMode] = useState(false);

  // Add chore modal
  const [choreModalOpen, setChoreModalOpen] = useState(false);
  const [choreForm, setChoreForm] = useState({
    title: '',
    memberId: '',
    routine: 'morning',
    stars: 1,
  });
  const [busy, setBusy] = useState(false);
  const [confirmDeleteChore, setConfirmDeleteChore] = useState(null);

  // Rewards modal
  const [rewardsOpen, setRewardsOpen] = useState(false);
  const [redeemKidId, setRedeemKidId] = useState('');
  const [newRewardTitle, setNewRewardTitle] = useState('');
  const [newRewardCost, setNewRewardCost] = useState(10);
  const [confirmDeleteReward, setConfirmDeleteReward] = useState(null);

  const kids = useMemo(() => {
    const kidList = (members || []).filter((m) => m.role === 'kid');
    return kidList.length > 0 ? kidList : (members || []).filter((m) => m.role !== 'family');
  }, [members]);

  const activeRedeemKid = useMemo(() => {
    return kids.find((k) => String(k.id) === String(redeemKidId)) || kids[0] || null;
  }, [kids, redeemKidId]);

  const memberMap = useMemo(() => new Map((members || []).map((m) => [m.id, m])), [members]);

  function openAddChore(memberId) {
    setChoreForm({
      title: '',
      memberId: memberId || kids[0]?.id || '',
      routine: routine === 'all' ? 'morning' : routine,
      stars: 1,
    });
    setChoreModalOpen(true);
  }

  async function handleToggle(chore) {
    // Instant tactile UI bump
    onOptimisticToggleChore(chore);
    try {
      await api.toggleChore(chore.id);
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not update chore');
      await onRefresh();
    }
  }

  async function handleCreateChore(e) {
    e.preventDefault();
    const title = choreForm.title.trim();
    if (!title || !choreForm.memberId) return;
    setBusy(true);
    try {
      await api.createChore({
        title,
        memberId: Number(choreForm.memberId) || choreForm.memberId,
        routine: choreForm.routine,
        stars: Math.max(1, Math.min(20, Number(choreForm.stars) || 1)),
      });
      setChoreModalOpen(false);
      onToast('Chore added');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not create chore');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteChore() {
    if (!confirmDeleteChore) return;
    setBusy(true);
    try {
      await api.deleteChore(confirmDeleteChore.id);
      setConfirmDeleteChore(null);
      onToast('Chore removed');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not delete chore');
    } finally {
      setBusy(false);
    }
  }

  async function handleRedeem(reward) {
    if (!activeRedeemKid) return;
    if ((activeRedeemKid.stars || 0) < reward.cost) {
      onError(`${activeRedeemKid.name} needs ${reward.cost - (activeRedeemKid.stars || 0)} more stars!`);
      return;
    }
    setBusy(true);
    try {
      await api.redeemReward(reward.id, activeRedeemKid.id);
      onToast(`${activeRedeemKid.name} redeemed "${reward.title}"!`);
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not redeem reward');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateReward(e) {
    e.preventDefault();
    const title = newRewardTitle.trim();
    if (!title) return;
    setBusy(true);
    try {
      await api.createReward({
        title,
        cost: Math.max(1, Math.min(500, Number(newRewardCost) || 10)),
      });
      setNewRewardTitle('');
      setNewRewardCost(10);
      onToast('Reward added');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not add reward');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteReward() {
    if (!confirmDeleteReward) return;
    setBusy(true);
    try {
      await api.deleteReward(confirmDeleteReward.id);
      setConfirmDeleteReward(null);
      onToast('Reward removed');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not delete reward');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Chores and Stars">
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">Chores &amp; Stars</h1>
          <div className="pill-group" role="tablist" aria-label="Routine filter">
            {ROUTINES.map((r) => (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={routine === r.id}
                className={routine === r.id ? 'pill-tab active' : 'pill-tab'}
                onClick={() => setRoutine(r.id)}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        <div className="view-actions">
          <button
            type="button"
            className="btn btn-sage btn-sm"
            onClick={() => {
              if (!redeemKidId && kids[0]) setRedeemKidId(kids[0].id);
              setRewardsOpen(true);
            }}
          >
            <Gift size={18} />
            <span>Rewards</span>
          </button>

          {isParent && (
            <>
              <button
                type="button"
                className={manageMode ? 'btn btn-secondary btn-sm' : 'btn btn-subtle btn-sm'}
                onClick={() => setManageMode((v) => !v)}
              >
                <Settings2 size={17} />
                <span>{manageMode ? 'Done Editing' : 'Edit'}</span>
              </button>

              <button type="button" className="btn btn-primary btn-sm" onClick={() => openAddChore()}>
                <Plus size={18} />
                <span>Add Chore</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Side-by-side Kid Columns */}
      <div className="chores-columns">
        {kids.map((kid) => {
          const cKey = colorKeyFromHex(kid.color);
          const kidChores = (chores || []).filter(
            (c) =>
              String(c.memberId) === String(kid.id) &&
              (routine === 'all' || c.routine === routine)
          );
          const doneCount = kidChores.filter((c) => c.completedToday).length;

          return (
            <div key={kid.id} className="kid-column">
              <div className={`kid-header tint-${cKey}`}>
                <div className="kid-identity">
                  <div className={`kid-avatar swatch-${cKey}`}>
                    {(kid.name || '?').slice(0, 1).toUpperCase()}
                  </div>
                  <div>
                    <h2 className="kid-name">{kid.name}</h2>
                    <div className="kid-progress">
                      {doneCount} of {kidChores.length} done today
                    </div>
                  </div>
                </div>

                <div className="star-badge" aria-label={`${kid.stars || 0} stars`}>
                  <Star size={19} fill="currentColor" />
                  <span>{kid.stars || 0}</span>
                </div>
              </div>

              <div className="chore-list">
                {kidChores.length === 0 ? (
                  <div className="empty-state">
                    No {routine === 'all' ? '' : `${routine} `}chores yet.
                  </div>
                ) : (
                  kidChores.map((chore) => (
                    <div key={chore.id} className="chore-row">
                      <button
                        type="button"
                        className={chore.completedToday ? 'chore-card done' : 'chore-card'}
                        aria-pressed={Boolean(chore.completedToday)}
                        onClick={() => handleToggle(chore)}
                      >
                        <div className="chore-check">
                          {chore.completedToday && <Check size={20} strokeWidth={3} />}
                        </div>
                        <div className="chore-info">
                          <div className="chore-title">{chore.title}</div>
                          <div className="chore-routine">
                            {(chore.routine || 'morning').replace('-', ' ')}
                          </div>
                        </div>
                        <div className="chore-stars">
                          +{chore.stars || 1}
                          <Star size={14} fill="currentColor" />
                        </div>
                      </button>

                      {isParent && manageMode && (
                        <button
                          type="button"
                          className="chore-del-btn"
                          aria-label={`Delete ${chore.title}`}
                          onClick={() => setConfirmDeleteChore(chore)}
                        >
                          <Trash2 size={18} />
                        </button>
                      )}
                    </div>
                  ))
                )}

                {isParent && manageMode && (
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    onClick={() => openAddChore(kid.id)}
                  >
                    <Plus size={16} /> Add chore for {kid.name}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Add Chore Modal */}
      <Modal open={choreModalOpen} title="Add Chore" onClose={() => setChoreModalOpen(false)}>
        <form onSubmit={handleCreateChore}>
          <div className="field">
            <label className="field-label" htmlFor="chore-title">Chore</label>
            <input
              id="chore-title"
              type="text"
              className="input"
              value={choreForm.title}
              onChange={(e) => setChoreForm({ ...choreForm, title: e.target.value })}
              placeholder="Brush teeth, Put shoes away..."
              required
              maxLength={80}
            />
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="chore-kid">Child</label>
              <select
                id="chore-kid"
                className="select"
                value={choreForm.memberId}
                onChange={(e) => setChoreForm({ ...choreForm, memberId: e.target.value })}
              >
                {kids.map((k) => (
                  <option key={k.id} value={k.id}>{k.name}</option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="chore-routine">Routine</label>
              <select
                id="chore-routine"
                className="select"
                value={choreForm.routine}
                onChange={(e) => setChoreForm({ ...choreForm, routine: e.target.value })}
              >
                <option value="morning">Morning</option>
                <option value="after-school">After-School</option>
                <option value="bedtime">Bedtime</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="chore-stars">Stars Earned</label>
            <input
              id="chore-stars"
              type="number"
              className="input"
              min={1}
              max={20}
              value={choreForm.stars}
              onChange={(e) => setChoreForm({ ...choreForm, stars: e.target.value })}
            />
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={() => setChoreModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Adding…' : 'Add Chore'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Rewards Drawer / Modal */}
      <Modal open={rewardsOpen} title="Star Rewards Shop" large onClose={() => setRewardsOpen(false)}>
        {kids.length > 0 && (
          <div className="member-chips">
            {kids.map((k) => {
              const cKey = colorKeyFromHex(k.color);
              const active = activeRedeemKid && String(activeRedeemKid.id) === String(k.id);
              return (
                <button
                  key={k.id}
                  type="button"
                  className={active ? `member-chip chip-active-${cKey}` : 'member-chip'}
                  onClick={() => setRedeemKidId(k.id)}
                >
                  <span>{k.name}</span>
                  <strong>· {k.stars || 0} ★</strong>
                </button>
              );
            })}
          </div>
        )}

        <div className="rewards-grid">
          {(rewards || []).map((reward) => {
            const canAfford = (activeRedeemKid?.stars || 0) >= reward.cost;
            return (
              <div key={reward.id} className="reward-card">
                <div>
                  <div className="reward-title">{reward.title}</div>
                  <div className="reward-cost">
                    <Star size={16} fill="currentColor" /> {reward.cost} stars
                  </div>
                </div>
                <div className="view-actions">
                  {isParent ? (
                    <>
                      <button
                        type="button"
                        className={canAfford ? 'btn btn-sage btn-sm' : 'btn btn-subtle btn-sm'}
                        disabled={!canAfford || busy}
                        onClick={() => handleRedeem(reward)}
                      >
                        Redeem
                      </button>
                      <button
                        type="button"
                        className="chore-del-btn"
                        aria-label={`Delete reward ${reward.title}`}
                        onClick={() => setConfirmDeleteReward(reward)}
                      >
                        <Trash2 size={16} />
                      </button>
                    </>
                  ) : (
                    <span className="secondary">
                      {canAfford
                        ? 'Ready to claim!'
                        : `${reward.cost - (activeRedeemKid?.stars || 0)} ★ to go`}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {isParent && (
          <form onSubmit={handleCreateReward} className="list-add-form" aria-label="Add reward">
            <input
              type="text"
              className="input"
              placeholder="New reward (e.g. Pick Friday movie)"
              value={newRewardTitle}
              onChange={(e) => setNewRewardTitle(e.target.value)}
              maxLength={80}
            />
            <input
              type="number"
              className="input"
              min={1}
              max={500}
              value={newRewardCost}
              onChange={(e) => setNewRewardCost(e.target.value)}
              aria-label="Star cost"
            />
            <button type="submit" className="btn btn-primary" disabled={busy || !newRewardTitle.trim()}>
              <Plus size={18} /> Add
            </button>
          </form>
        )}

        {redemptions && redemptions.length > 0 && (
          <div className="field">
            <div className="field-label">Recent Redemptions</div>
            {redemptions.slice(0, 5).map((r) => {
              const kid = memberMap.get(r.memberId);
              return (
                <div key={r.id} className="secondary">
                  {kid?.name || 'Child'} redeemed <strong>{r.rewardTitle}</strong> ({r.cost} ★)
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={Boolean(confirmDeleteChore)}
        title="Delete Chore"
        message={`Remove "${confirmDeleteChore?.title || ''}"?`}
        confirmLabel="Delete"
        busy={busy}
        onConfirm={handleDeleteChore}
        onCancel={() => setConfirmDeleteChore(null)}
      />

      <ConfirmModal
        open={Boolean(confirmDeleteReward)}
        title="Delete Reward"
        message={`Remove "${confirmDeleteReward?.title || ''}" from the rewards shop?`}
        confirmLabel="Delete"
        busy={busy}
        onConfirm={handleDeleteReward}
        onCancel={() => setConfirmDeleteReward(null)}
      />
    </section>
  );
}
