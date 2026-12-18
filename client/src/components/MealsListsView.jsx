import React, { useMemo, useState } from 'react';
import { Check, Plus, ShoppingCart, Trash2, UtensilsCrossed } from 'lucide-react';
import { api } from '../api';
import { DAY_NAMES_FULL, DAY_NAMES_SHORT, getTodayDayOfWeekIndex } from '../utils';
import { ConfirmModal, Modal } from './Modal';

export function MealsListsView({ meals, lists, isParent = true, onRefresh, onToast, onError }) {
  const [listTab, setListTab] = useState('grocery'); // 'grocery' | 'todo'
  const [newItemText, setNewItemText] = useState('');
  const [busy, setBusy] = useState(false);

  // Edit meal modal
  const [editingDay, setEditingDay] = useState(null);
  const [mealForm, setMealForm] = useState({ title: '', ingredients: '', notes: '' });

  // Confirm clear completed
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const todayIdx = getTodayDayOfWeekIndex();

  const mealByDay = useMemo(() => {
    const map = new Map();
    for (const m of meals || []) {
      map.set(Number(m.dayOfWeek), m);
    }
    return map;
  }, [meals]);

  const activeItems = useMemo(() => {
    return (lists || [])
      .filter((item) => item.listType === listTab)
      .sort((a, b) => Number(Boolean(a.completed)) - Number(Boolean(b.completed)));
  }, [lists, listTab]);

  const completedCount = activeItems.filter((i) => i.completed).length;

  function openEditMeal(dayIdx) {
    const existing = mealByDay.get(dayIdx);
    setEditingDay(dayIdx);
    setMealForm({
      title: existing?.title || '',
      ingredients: existing?.ingredients || '',
      notes: existing?.notes || '',
    });
  }

  async function handleSaveMeal(e) {
    e.preventDefault();
    if (editingDay === null) return;
    setBusy(true);
    try {
      await api.saveMeal({
        dayOfWeek: editingDay,
        title: mealForm.title.trim(),
        ingredients: mealForm.ingredients.trim(),
        notes: mealForm.notes.trim(),
      });
      setEditingDay(null);
      onToast(`${DAY_NAMES_FULL[editingDay]} dinner saved`);
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not save meal');
    } finally {
      setBusy(false);
    }
  }

  async function handleSendToGrocery(dayIdx) {
    setBusy(true);
    try {
      const res = await api.sendMealToGrocery(dayIdx);
      const count = res?.addedCount ?? res?.added?.length;
      onToast(
        count ? `Added ${count} ingredient${count === 1 ? '' : 's'} to Shopping List` : 'Sent to Shopping List'
      );
      setListTab('grocery');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not send ingredients to shopping list');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddListItem(e) {
    e.preventDefault();
    const text = newItemText.trim();
    if (!text) return;
    setBusy(true);
    try {
      await api.createListItem({ listType: listTab, text });
      setNewItemText('');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not add item');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleListItem(item) {
    try {
      await api.toggleListItem(item.id);
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not update item');
    }
  }

  async function handleDeleteListItem(item) {
    try {
      await api.deleteListItem(item.id);
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not delete item');
    }
  }

  async function handleClearCompleted() {
    setBusy(true);
    try {
      await api.clearCompletedListItems(listTab);
      setConfirmClearOpen(false);
      onToast('Cleared completed items');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not clear completed items');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Meals and Lists">
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">Meals &amp; Lists</h1>
        </div>
      </div>

      <div className="meals-lists-grid">
        {/* Left: Mon-Sun Dinner Planner */}
        <div>
          <h2 className="sonos-section-title">
            <span>Weekly Dinner Plan</span>
          </h2>
          <div className="meal-days">
            {DAY_NAMES_SHORT.map((shortDay, idx) => {
              const meal = mealByDay.get(idx);
              const isToday = idx === todayIdx;
              const hasIngredients = Boolean(meal?.ingredients?.trim());

              return (
                <div key={shortDay} className={isToday ? 'meal-card is-today' : 'meal-card'}>
                  {isParent ? (
                    <button
                      type="button"
                      className="meal-day-btn"
                      onClick={() => openEditMeal(idx)}
                    >
                      <div className="meal-day-badge">{shortDay}</div>
                      <div className="meal-info">
                        <div className="meal-title">
                          {meal?.title ? meal.title : <span className="muted">Tap to plan dinner…</span>}
                        </div>
                        {meal?.ingredients && (
                          <div className="meal-ingredients truncate">{meal.ingredients}</div>
                        )}
                      </div>
                    </button>
                  ) : (
                    <div className="meal-day-btn meal-day-static">
                      <div className="meal-day-badge">{shortDay}</div>
                      <div className="meal-info">
                        <div className="meal-title">
                          {meal?.title ? meal.title : <span className="muted">Not planned yet</span>}
                        </div>
                        {meal?.ingredients && (
                          <div className="meal-ingredients truncate">{meal.ingredients}</div>
                        )}
                      </div>
                    </div>
                  )}

                  {isParent && hasIngredients && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={busy}
                      onClick={() => handleSendToGrocery(idx)}
                      title="Send ingredients to Shopping List"
                    >
                      <ShoppingCart size={16} />
                      <span>To List</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Shared Grocery & Family To-Do Lists */}
        <div className="card list-panel">
          <div className="view-header">
            <div className="pill-group" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={listTab === 'grocery'}
                className={listTab === 'grocery' ? 'pill-tab active' : 'pill-tab'}
                onClick={() => setListTab('grocery')}
              >
                Shopping List
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={listTab === 'todo'}
                className={listTab === 'todo' ? 'pill-tab active' : 'pill-tab'}
                onClick={() => setListTab('todo')}
              >
                Family To-Do
              </button>
            </div>

            {isParent && completedCount > 0 && (
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={() => setConfirmClearOpen(true)}
              >
                Clear Done ({completedCount})
              </button>
            )}
          </div>

          {isParent && (
            <form onSubmit={handleAddListItem} className="list-add-form">
              <input
                type="text"
                className="input"
                value={newItemText}
                onChange={(e) => setNewItemText(e.target.value)}
                placeholder={
                  listTab === 'grocery' ? 'Add milk, apples, pasta…' : 'Add family task…'
                }
                maxLength={120}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !newItemText.trim()}
              >
                <Plus size={18} />
                <span>Add</span>
              </button>
            </form>
          )}

          <div className="list-items">
            {activeItems.length === 0 ? (
              <div className="empty-state">
                <UtensilsCrossed size={24} />
                <p>
                  {listTab === 'grocery'
                    ? isParent
                      ? 'Shopping list is empty. Add items above or tap "To List" on any dinner!'
                      : 'Shopping list is empty. Add items from your phone!'
                    : 'All caught up on family to-dos!'}
                </p>
              </div>
            ) : (
              activeItems.map((item) => (
                <div
                  key={item.id}
                  className={item.completed ? 'list-item completed' : 'list-item'}
                >
                  <button
                    type="button"
                    className="list-check-btn"
                    aria-pressed={Boolean(item.completed)}
                    onClick={() => handleToggleListItem(item)}
                  >
                    <div className="list-checkbox">
                      {item.completed && <Check size={17} strokeWidth={3} />}
                    </div>
                    <span className="list-text">{item.text}</span>
                  </button>
                  {isParent && (
                    <button
                      type="button"
                      className="chore-del-btn"
                      aria-label={`Remove ${item.text}`}
                      onClick={() => handleDeleteListItem(item)}
                    >
                      <Trash2 size={17} />
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Edit Meal Modal */}
      <Modal
        open={editingDay !== null}
        title={editingDay !== null ? `${DAY_NAMES_FULL[editingDay]} Dinner` : 'Dinner'}
        onClose={() => setEditingDay(null)}
      >
        <form onSubmit={handleSaveMeal}>
          <div className="field">
            <label className="field-label" htmlFor="meal-title">Dinner</label>
            <input
              id="meal-title"
              type="text"
              className="input"
              value={mealForm.title}
              onChange={(e) => setMealForm({ ...mealForm, title: e.target.value })}
              placeholder="Spaghetti Bolognese, Taco Night..."
              maxLength={100}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="meal-ing">
              Ingredients (comma-separated — used for 1-tap "To List")
            </label>
            <textarea
              id="meal-ing"
              className="textarea"
              value={mealForm.ingredients}
              onChange={(e) => setMealForm({ ...mealForm, ingredients: e.target.value })}
              placeholder="Spaghetti, beef mince, passata, garlic, parmesan"
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="meal-notes">Notes (optional)</label>
            <input
              id="meal-notes"
              type="text"
              className="input"
              value={mealForm.notes}
              onChange={(e) => setMealForm({ ...mealForm, notes: e.target.value })}
              placeholder="Prep at 5pm"
            />
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={() => setEditingDay(null)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save Dinner'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={confirmClearOpen}
        title="Clear Completed Items"
        message={`Remove ${completedCount} completed item${completedCount === 1 ? '' : 's'} from ${
          listTab === 'grocery' ? 'Shopping List' : 'Family To-Do'
        }?`}
        confirmLabel="Clear Done"
        busy={busy}
        onConfirm={handleClearCompleted}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </section>
  );
}
