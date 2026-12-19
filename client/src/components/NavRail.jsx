import React from 'react';
import {
  CalendarCheck,
  CalendarDays,
  CheckSquare,
  Disc3,
  Lightbulb,
  Music,
  Radio,
  Settings,
  Sparkles,
  Speaker,
  UtensilsCrossed,
} from 'lucide-react';

const NAV_ITEMS = [
  { id: 'today', label: 'Today', Icon: CalendarCheck },
  { id: 'calendar', label: 'Calendar', Icon: CalendarDays },
  { id: 'chores', label: 'Chores', Icon: CheckSquare },
  { id: 'meals', label: 'Meals', Icon: UtensilsCrossed },
  { id: 'home', label: 'Lights', Icon: Lightbulb },
  { id: 'sonos', label: 'Sonos', Icon: Speaker },
  { id: 'spotify', label: 'Spotify', Icon: Music },
  { id: 'jukebox', label: 'Jukebox', Icon: Disc3 },
  { id: 'radio', label: 'Radio', Icon: Radio },
  { id: 'gemini', label: 'Gemini', Icon: Sparkles },
  { id: 'settings', label: 'Settings', Icon: Settings },
];

export function NavRail({ activeTab, isParent = true, visibleTabs = null, onSelect }) {
  const allowedSet =
    Array.isArray(visibleTabs) && visibleTabs.length > 0 ? new Set(visibleTabs) : null;

  const visibleItems = NAV_ITEMS.filter((item) => {
    if (item.id === 'settings') return isParent;
    if (!allowedSet) return true;
    return allowedSet.has(item.id);
  });

  return (
    <nav className="nav-rail" aria-label="Main sections">
      {visibleItems.map(({ id, label, Icon }) => {
        const active = activeTab === id;
        return (
          <button
            key={id}
            type="button"
            className={active ? 'nav-item active' : 'nav-item'}
            aria-current={active ? 'page' : undefined}
            onClick={() => onSelect(id)}
          >
            <Icon size={24} strokeWidth={active ? 2.4 : 2} />
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
