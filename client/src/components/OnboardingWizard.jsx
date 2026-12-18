import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Home,
  LayoutGrid,
  Plug,
  Plus,
  Tablet,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { COLOR_PALETTE } from '../utils';
import { IntegrationsSetupCard } from './IntegrationsSetupCard';

const FEATURE_OPTIONS = [
  { id: 'today', label: 'Today Agenda', desc: 'At-a-glance daily schedule & weather' },
  { id: 'calendar', label: 'Family Calendar', desc: 'Week & month views + Google/iCal sync' },
  { id: 'chores', label: 'Chores & Stars', desc: 'Kids routines, stars & reward shop' },
  { id: 'meals', label: 'Meals & Lists', desc: 'Weekly dinner plan & shopping lists' },
  { id: 'home', label: 'Smart Lights', desc: 'Tapo, Kasa & Govee LAN control' },
  { id: 'sonos', label: 'Sonos Music', desc: 'Room speakers, volume & grouping' },
  { id: 'spotify', label: 'Spotify Search', desc: 'Play albums & playlists to Sonos' },
  { id: 'jukebox', label: 'Jukebox Wall', desc: 'CD Player, Marshall Vinyl & Wallbox 50' },
  { id: 'gemini', label: 'Gemini Assistant', desc: 'Optional AI voice & chat helper' },
];

const WEATHER_PRESETS = [
  { label: 'London', lat: 51.5072, lon: -0.1276 },
  { label: 'New York', lat: 40.7128, lon: -74.006 },
  { label: 'San Francisco', lat: 37.7749, lon: -122.4194 },
  { label: 'Sydney', lat: -33.8688, lon: 151.2093 },
];

export function OnboardingWizard({
  open,
  members = [],
  settings = {},
  onClose,
  onRefresh,
  onRefreshWeather,
  onRefreshSonos,
  onRefreshTapo,
  onToast,
  onError,
}) {
  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);

  // Step 1: Household
  const [hubName, setHubName] = useState(settings?.hubName || 'Family Hub');
  const [weatherLabel, setWeatherLabel] = useState(settings?.weatherLabel || 'London');
  const [weatherLat, setWeatherLat] = useState(String(settings?.weatherLat ?? '51.5072'));
  const [weatherLon, setWeatherLon] = useState(String(settings?.weatherLon ?? '-0.1276'));
  const [tempUnit, setTempUnit] = useState(settings?.tempUnit || 'C');
  const [memberDrafts, setMemberDrafts] = useState([]);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberRole, setNewMemberRole] = useState('kid');

  // Step 2: Features
  const [pickedTabs, setPickedTabs] = useState(() =>
    Array.isArray(settings?.visibleTabs) && settings.visibleTabs.length > 0
      ? settings.visibleTabs
      : ['today', 'calendar', 'chores', 'meals', 'home', 'sonos', 'spotify', 'jukebox']
  );

  // Step 4: Tablet pairing
  const [pairingCode, setPairingCode] = useState(null);
  const [generatingCode, setGeneratingCode] = useState(false);

  useEffect(() => {
    if (!open) return;
    setHubName(settings?.hubName || 'Family Hub');
    setWeatherLabel(settings?.weatherLabel || 'London');
    setWeatherLat(String(settings?.weatherLat ?? '51.5072'));
    setWeatherLon(String(settings?.weatherLon ?? '-0.1276'));
    setTempUnit(settings?.tempUnit || 'C');
    if (Array.isArray(settings?.visibleTabs) && settings.visibleTabs.length > 0) {
      setPickedTabs(settings.visibleTabs);
    }
    setMemberDrafts(
      members.map((m) => ({
        id: m.id,
        name: m.name,
        role: m.role,
        color: m.color,
      }))
    );
  }, [open, settings, members]);

  if (!open) return null;

  const steps = [
    { title: 'Household', icon: Home },
    { title: 'Features', icon: LayoutGrid },
    { title: 'Integrations', icon: Plug },
    { title: 'Pair Tablet', icon: Tablet },
  ];

  async function saveHouseholdStep() {
    setSaving(true);
    try {
      const latNum = Number(weatherLat);
      const lonNum = Number(weatherLon);
      const patch = {
        hubName: hubName.trim() || 'Family Hub',
        weatherLabel: weatherLabel.trim() || 'Home',
        tempUnit,
      };
      if (Number.isFinite(latNum) && latNum >= -90 && latNum <= 90) patch.weatherLat = latNum;
      if (Number.isFinite(lonNum) && lonNum >= -180 && lonNum <= 180) patch.weatherLon = lonNum;

      await api.updateSettings(patch);

      for (const draft of memberDrafts) {
        const orig = members.find((m) => m.id === draft.id);
        if (orig && (orig.name !== draft.name.trim() || orig.color !== draft.color)) {
          if (draft.name.trim()) {
            await api.updateMember(draft.id, { name: draft.name.trim(), color: draft.color });
          }
        }
      }
      await onRefresh?.();
      onRefreshWeather?.();
      setStep(1);
    } catch (err) {
      onError?.(err.message || 'Could not save household settings');
    } finally {
      setSaving(false);
    }
  }

  async function handleAddMember(e) {
    e.preventDefault();
    const clean = newMemberName.trim();
    if (!clean) return;
    setSaving(true);
    try {
      const color = COLOR_PALETTE[members.length % COLOR_PALETTE.length];
      await api.createMember({ name: clean, role: newMemberRole, color });
      setNewMemberName('');
      await onRefresh?.();
      onToast?.(`Added ${clean}`);
    } catch (err) {
      onError?.(err.message || 'Could not add family member');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteMember(id) {
    if (members.length <= 1) return;
    setSaving(true);
    try {
      await api.deleteMember(id);
      await onRefresh?.();
    } catch (err) {
      onError?.(err.message || 'Could not remove member');
    } finally {
      setSaving(false);
    }
  }

  async function saveFeaturesStep() {
    if (pickedTabs.length === 0) {
      onError?.('Keep at least one section enabled');
      return;
    }
    setSaving(true);
    try {
      await api.updateSettings({ visibleTabs: pickedTabs });
      await onRefresh?.();
      setStep(2);
    } catch (err) {
      onError?.(err.message || 'Could not save features');
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerateCode() {
    setGeneratingCode(true);
    try {
      const res = await api.createKioskCode();
      setPairingCode(res.code);
    } catch (err) {
      onError?.(err.message || 'Could not generate pairing code');
    } finally {
      setGeneratingCode(false);
    }
  }

  async function finishWizard() {
    setSaving(true);
    try {
      await api.updateSettings({ onboardingCompleted: true });
      await onRefresh?.();
      onToast?.('Family Hub setup complete!');
      onClose?.();
    } catch (err) {
      onError?.(err.message || 'Could not save onboarding state');
    } finally {
      setSaving(false);
    }
  }

  const relevantServices = [];
  if (pickedTabs.includes('sonos') || pickedTabs.includes('jukebox') || pickedTabs.includes('spotify')) {
    relevantServices.push('sonos', 'spotify');
  }
  if (pickedTabs.includes('home')) {
    relevantServices.push('tapo', 'govee');
  }
  if (pickedTabs.includes('calendar') || pickedTabs.includes('today')) {
    relevantServices.push('google');
  }
  if (pickedTabs.includes('gemini')) {
    relevantServices.push('gemini');
  }

  return (
    <div className="wizard-overlay" role="dialog" aria-modal="true" aria-label="Family Hub Setup Guide">
      <div className="wizard-modal">
        <div className="wizard-header">
          <div>
            <h2>Welcome to Family Hub</h2>
            <p className="desc">Personalise your board and connect only the smart home services you use.</p>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={finishWizard} aria-label="Skip setup guide">
            <X size={18} />
            <span>Skip</span>
          </button>
        </div>

        <div className="wizard-stepper" role="tablist">
          {steps.map((s, idx) => {
            const Icon = s.icon;
            const active = idx === step;
            const done = idx < step;
            return (
              <button
                key={s.title}
                type="button"
                className={`wizard-step-pill ${active ? 'active' : ''} ${done ? 'done' : ''}`}
                onClick={() => setStep(idx)}
              >
                <span className="wizard-step-num">{done ? <Check size={13} /> : idx + 1}</span>
                <Icon size={14} />
                <span>{s.title}</span>
              </button>
            );
          })}
        </div>

        <div className="wizard-body">
          {step === 0 && (
            <div className="wizard-panel">
              <h3>1. Name your Hub &amp; Family</h3>
              <div className="form-row">
                <div className="form-field">
                  <label htmlFor="wiz-hub-name">Hub Title</label>
                  <input
                    id="wiz-hub-name"
                    type="text"
                    value={hubName}
                    onChange={(e) => setHubName(e.target.value)}
                    placeholder="e.g. The Smith Family Hub"
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="wiz-temp">Temperature Unit</label>
                  <select id="wiz-temp" value={tempUnit} onChange={(e) => setTempUnit(e.target.value)}>
                    <option value="C">Celsius (°C)</option>
                    <option value="F">Fahrenheit (°F)</option>
                  </select>
                </div>
              </div>

              <div className="form-row">
                <div className="form-field">
                  <label htmlFor="wiz-city">Weather Location Name</label>
                  <input
                    id="wiz-city"
                    type="text"
                    value={weatherLabel}
                    onChange={(e) => setWeatherLabel(e.target.value)}
                    placeholder="e.g. Bristol"
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="wiz-lat">Latitude</label>
                  <input
                    id="wiz-lat"
                    type="text"
                    value={weatherLat}
                    onChange={(e) => setWeatherLat(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="wiz-lon">Longitude</label>
                  <input
                    id="wiz-lon"
                    type="text"
                    value={weatherLon}
                    onChange={(e) => setWeatherLon(e.target.value)}
                  />
                </div>
              </div>
              <div className="wizard-preset-row">
                <span className="int-hint">Quick presets:</span>
                {WEATHER_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setWeatherLabel(p.label);
                      setWeatherLat(String(p.lat));
                      setWeatherLon(String(p.lon));
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <h4 style={{ marginTop: 18, marginBottom: 8 }}>Family Members</h4>
              <div className="wizard-members-list">
                {memberDrafts.map((m, idx) => (
                  <div key={m.id} className="wizard-member-row">
                    <span className="wizard-member-dot" style={{ background: m.color }} />
                    <input
                      type="text"
                      value={m.name}
                      onChange={(e) => {
                        const val = e.target.value;
                        setMemberDrafts((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, name: val } : item))
                        );
                      }}
                    />
                    <span className="int-badge int-badge--idle">{m.role}</span>
                    {memberDrafts.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => handleDeleteMember(m.id)}
                        aria-label={`Remove ${m.name}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <form className="wizard-add-member" onSubmit={handleAddMember}>
                <input
                  type="text"
                  placeholder="Add another member name…"
                  value={newMemberName}
                  onChange={(e) => setNewMemberName(e.target.value)}
                />
                <select value={newMemberRole} onChange={(e) => setNewMemberRole(e.target.value)}>
                  <option value="parent">Parent</option>
                  <option value="kid">Kid</option>
                  <option value="family">Family</option>
                </select>
                <button type="submit" className="btn btn-secondary btn-sm" disabled={saving || !newMemberName.trim()}>
                  <Plus size={14} />
                  <span>Add</span>
                </button>
              </form>
            </div>
          )}

          {step === 1 && (
            <div className="wizard-panel">
              <h3>2. Choose which sections appear on your Hub</h3>
              <p className="desc">Turn off anything you don&apos;t need — you can change this anytime in Settings.</p>
              <div className="wizard-features-grid">
                {FEATURE_OPTIONS.map((opt) => {
                  const checked = pickedTabs.includes(opt.id);
                  return (
                    <label key={opt.id} className={`wizard-feature-card ${checked ? 'checked' : ''}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setPickedTabs((prev) => Array.from(new Set([...prev, opt.id])));
                          } else {
                            setPickedTabs((prev) => prev.filter((id) => id !== opt.id));
                          }
                        }}
                      />
                      <div>
                        <div className="wizard-feature-title">{opt.label}</div>
                        <div className="wizard-feature-desc">{opt.desc}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="wizard-panel">
              <h3>3. Connect Smart Home &amp; Music (Optional)</h3>
              <p className="desc">
                Click any integration below to follow its step-by-step setup, or skip straight to pairing your tablet and come back later in <strong>Settings → Integrations</strong>.
              </p>
              <IntegrationsSetupCard
                authRole="parent"
                compact
                onlyServices={relevantServices.length > 0 ? relevantServices : null}
                onRefreshSonos={onRefreshSonos}
                onRefreshTapo={onRefreshTapo}
                onRefreshBootstrap={onRefresh}
                onToast={onToast}
                onError={onError}
              />
            </div>
          )}

          {step === 3 && (
            <div className="wizard-panel">
              <h3>4. Pair Your First Wall Tablet</h3>
              <p className="desc">
                Open <code>{window.location.origin}</code> on your wall tablet (or launch the Family Hub Fire Kiosk app), tap <strong>Pair This Tablet</strong>, and enter this 6-character code:
              </p>
              <div className="wizard-pair-box">
                {pairingCode ? (
                  <>
                    <div className="wizard-pair-code">{pairingCode}</div>
                    <p className="int-hint">Expires in 5 minutes · Single use</p>
                  </>
                ) : (
                  <p className="int-hint">Generate a one-time code whenever your tablet is ready.</p>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleGenerateCode}
                  disabled={generatingCode}
                >
                  <Tablet size={17} />
                  <span>{generatingCode ? 'Generating…' : pairingCode ? 'Generate New Code' : 'Generate Pairing Code'}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="wizard-footer">
          {step > 0 ? (
            <button type="button" className="btn btn-ghost" onClick={() => setStep((s) => s - 1)} disabled={saving}>
              <ArrowLeft size={16} />
              <span>Back</span>
            </button>
          ) : (
            <span />
          )}

          {step === 0 && (
            <button type="button" className="btn btn-primary" onClick={saveHouseholdStep} disabled={saving}>
              <span>{saving ? 'Saving…' : 'Save & Continue'}</span>
              <ArrowRight size={16} />
            </button>
          )}
          {step === 1 && (
            <button type="button" className="btn btn-primary" onClick={saveFeaturesStep} disabled={saving}>
              <span>{saving ? 'Saving…' : 'Save & Continue'}</span>
              <ArrowRight size={16} />
            </button>
          )}
          {step === 2 && (
            <button type="button" className="btn btn-primary" onClick={() => setStep(3)}>
              <span>Next: Pair Tablet</span>
              <ArrowRight size={16} />
            </button>
          )}
          {step === 3 && (
            <button type="button" className="btn btn-primary" onClick={finishWizard} disabled={saving}>
              <Check size={16} />
              <span>{saving ? 'Finishing…' : 'Finish & Open Hub'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
