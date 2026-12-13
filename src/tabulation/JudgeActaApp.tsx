import { Fragment, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Check, CircleCheck, Copy, Send, TriangleAlert } from 'lucide-react';
import { SPEAKER_POSITIONS } from '../scoring';
import { compactActaWarnings, validateJointActa } from './acta';
import { effectivePenalties } from './penalties';
import { ADUMA_RUBRIC, presetSettings } from './presets';
import { SPEAKER_ROLES, type SpeakerRole, type TabJointActa, type TabPenalties, type TabSettings, type TabSpeaker } from './types';
import { copyText, formatNumber, parseDecimal } from './ui';
import { actaCodeMessage, decodeActaLink, encodeActaCode, whatsAppUrl, type ActaEntry, type ActaLink } from './whatsapp';
import { apiConfigured, getPublicActaStatus, resolveActaShortLink, submitPublicActa } from '../api';
import { isActaLinkSnapshot } from './actaShortLink';

interface PhoneDraft {
  favor: string;
  winner: string;
  quick: boolean;
  items: Record<string, Record<string, string>>;
  quickTotals: Record<string, string>;
  writtenTotals: Record<string, string>;
  penalties: Record<string, { warnings: string; minors: string; majors: string }>;
  speakers: Record<string, Record<string, { score?: string; scores?: Partial<Record<SpeakerRole, string>>; roles: SpeakerRole[] }>>;
  notes: string;
  signedBy: string;
  sentAt: number | null;
}

const ROLE_LABELS = Object.fromEntries(SPEAKER_POSITIONS.map((position) => [position.value, position.label])) as Record<SpeakerRole, string>;
const DESCRIPTIONS = new Map(ADUMA_RUBRIC.map((item) => [item.id, item.description]));
const draftKey = (link: ActaLink) => 'ledu-acta-borrador-v1:' + link.debate;
const count = (text: string) => Math.max(0, Math.floor(parseDecimal(text) ?? 0));

function emptyDraft(link: ActaLink): PhoneDraft {
  return { favor: '', winner: '', quick: false, items: {}, quickTotals: {}, writtenTotals: {}, penalties: {}, speakers: {}, notes: '', signedBy: link.jury[0] ?? '', sentAt: null };
}

/** The draft survives closing the browser or losing the connection: it lives on the phone until it is sent. */
function loadDraft(link: ActaLink): PhoneDraft {
  try {
    const stored = JSON.parse(window.localStorage.getItem(draftKey(link)) ?? 'null') as Partial<PhoneDraft> | null;
    return stored && typeof stored === 'object' ? { ...emptyDraft(link), ...stored } : emptyDraft(link);
  } catch {
    return emptyDraft(link);
  }
}

function numbers(values: Record<string, string> | undefined): Record<string, number> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, text]) => [key, parseDecimal(text)]).filter((entry): entry is [string, number] => entry[1] !== null));
}

function toEntry(link: ActaLink, draft: PhoneDraft, sentAt: number): ActaEntry {
  const elimination = link.round.elimination;
  const teamIds = link.teams.map((team) => team.id);
  const written = numbers(draft.writtenTotals);
  return {
    favor: draft.favor,
    winner: draft.winner,
    items: elimination ? {} : Object.fromEntries(teamIds.map((teamId) => [teamId, numbers(draft.items[teamId])])),
    ...(!elimination && draft.quick ? { quickTotals: numbers(draft.quickTotals) } : {}),
    ...(!elimination && Object.keys(written).length ? { writtenTotals: written } : {}),
    penalties: elimination ? {} : Object.fromEntries(teamIds.map((teamId): [string, TabPenalties] => {
      const penalty = draft.penalties[teamId];
      return [teamId, { warnings: count(penalty?.warnings ?? ''), minors: count(penalty?.minors ?? ''), majors: count(penalty?.majors ?? ''), disqualified: false }];
    })),
    speakers: elimination || !link.rules.speakerScores ? {} : Object.fromEntries(teamIds.map((teamId) => [teamId, Object.entries(draft.speakers[teamId] ?? {}).flatMap(([speakerId, row]) => {
      const roles = SPEAKER_ROLES.filter((role) => row.roles.includes(role));
      const scores = Object.fromEntries(roles.map((role) => [role, parseDecimal(row.scores?.[role] ?? row.score ?? '')]).filter((item): item is [SpeakerRole, number] => item[1] !== null));
      return !roles.length && !Object.keys(scores).length ? [] : [{ speakerId, ...(Object.keys(scores).length ? { scores } : {}), roles }];
    })])),
    notes: draft.notes.trim(),
    signedBy: draft.signedBy.trim(),
    sentAt,
  };
}

/** Number of a section of the acta, replaced by a tick once the section is filled in. */
function Step({ number, done }: { number: number; done: boolean }) {
  return <span className={'acta-step' + (done ? ' done' : '')} aria-hidden="true">{done ? <Check size={14} strokeWidth={3} /> : number}</span>;
}

/** Page opened from the WhatsApp link: one debate's acta, filled on the phone and sent back by WhatsApp. */
export default function JudgeActaApp() {
  // Opening another link in the same tab only changes the hash: the page must follow it, or the judge would fill
  // the previous debate's acta.
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onHashChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  const [resolvedShortLink, setResolvedShortLink] = useState<{ hash: string; link: ActaLink | null; error: string | null } | null>(null);
  useEffect(() => {
    const match = /^#?S8-([0-9A-HJKMNP-TV-Z]{8})$/i.exec(hash.trim());
    if (!match) { setResolvedShortLink(null); return; }
    let active = true;
    setResolvedShortLink({ hash, link: null, error: null });
    void resolveActaShortLink(match[1].toUpperCase()).then(({ snapshot }) => {
      if (!active) return;
      if (!isActaLinkSnapshot(snapshot)) {
        setResolvedShortLink({ hash, link: null, error: 'El contenido del enlace corto no es válido. Pide a la mesa que genere otro.' });
        return;
      }
      setResolvedShortLink({ hash, link: snapshot, error: null });
    }).catch((error: unknown) => {
      if (active) setResolvedShortLink({ hash, link: null, error: error instanceof Error ? error.message : 'No se ha podido recuperar el acta.' });
    });
    return () => { active = false; };
  }, [hash]);
  const parsed = useMemo(() => {
    if (/^#?S8-/i.test(hash.trim())) {
      if (!resolvedShortLink || resolvedShortLink.hash !== hash) return { link: null, error: 'Recuperando el acta…' };
      return { link: resolvedShortLink.link, error: resolvedShortLink.error };
    }
    try {
      return { link: decodeActaLink(hash), error: null };
    } catch (error) {
      return { link: null, error: error instanceof Error ? error.message : 'El enlace no es válido.' };
    }
  }, [hash, resolvedShortLink]);
  if (!parsed.link) {
    return <main className="acta-shell"><section className="acta-card acta-error" role="alert"><TriangleAlert size={22} /><h1>{parsed.error === 'Recuperando el acta…' ? 'Recuperando el acta' : 'No se puede abrir el acta'}</h1><p>{parsed.error}</p></section></main>;
  }
  return <JudgeActa key={parsed.link.debate} link={parsed.link} />;
}

function JudgeActa({ link }: { link: ActaLink }) {
  const [draft, setDraft] = useState<PhoneDraft>(() => loadDraft(link));
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    try {
      window.localStorage.setItem(draftKey(link), JSON.stringify(draft));
    } catch { /* Private mode: the form still works while the page is open. */ }
  }, [draft, link]);
  useEffect(() => {
    document.title = 'Acta · ' + link.round.name + (link.venue ? ' · ' + link.venue : '');
  }, [link]);
  // The submission state is authoritative on the server, not in localStorage: reopening the public link
  // on another device must not allow a second acta to be created for the same debate.
  useEffect(() => {
    if (!apiConfigured || !link.tournamentId) return;
    let active = true;
    const refreshStatus = async () => {
      try {
        const status = await getPublicActaStatus(link.tournamentId!, link.debate);
        if (active && status.submitted) setSubmitted(true);
      } catch { /* If status cannot be checked, keep the form available; sending still enforces uniqueness. */ }
    };
    void refreshStatus();
    const interval = window.setInterval(() => void refreshStatus(), 10000);
    return () => { active = false; window.clearInterval(interval); };
  }, [link]);

  const elimination = link.round.elimination;
  const settings: TabSettings = useMemo(() => ({ ...presetSettings('aduma'), ...link.rules }), [link]);
  const teamName = (teamId: string) => link.teams.find((team) => team.id === teamId)?.name ?? 'Equipo';
  const ordered = draft.favor && link.teams.some((team) => team.id === draft.favor)
    ? [link.teams.find((team) => team.id === draft.favor)!, link.teams.find((team) => team.id !== draft.favor)!]
    : link.teams;
  const speakers = useMemo(() => new Map<string, TabSpeaker>(link.teams.flatMap((team) => team.members.map((member) => [member.id, { id: member.id, teamId: team.id, name: member.name }] as [string, TabSpeaker]))), [link]);
  const edit = (mutate: (current: PhoneDraft) => PhoneDraft) => setDraft((current) => ({ ...mutate(current), sentAt: null }));

  // The acta's time changes with its content only, so sending it again yields the same code.
  const content = JSON.stringify({ ...draft, sentAt: null });
  const editedAt = useMemo(() => Date.now(), [content]);
  const entry = useMemo(() => toEntry(link, draft, editedAt), [link, draft, editedAt]);
  const check = useMemo(() => {
    const acta: TabJointActa = { winnerTeamId: entry.winner, items: entry.items, ...(entry.quickTotals ? { quickTotals: entry.quickTotals } : {}), ...(entry.writtenTotals ? { writtenTotals: entry.writtenTotals } : {}), speakers: entry.speakers };
    return validateJointActa(acta, entry.penalties, { settings, teamIds: [link.teams[0].id, link.teams[1].id], speakers, elimination, teamName });
  }, [entry, settings, link, speakers, elimination]);
  const missingSpeakerRoles = check.warnings.filter((warning) => warning.includes('Falta indicar quién hizo alguna de las intervenciones'));
  const ready = !check.issues.length && !check.missing.length && missingSpeakerRoles.length === 0;
  const summary = !entry.winner ? '' : 'gana ' + teamName(entry.winner) + (elimination ? '' : ' (' + link.teams.map((team) => formatNumber(check.totals[team.id]?.net ?? null)).join(' – ') + ' ítems netos)');
  const message = actaCodeMessage(link, entry, summary);
  const sendActa = async () => {
    if (sending || !ready) return;
    setSending(true);
    const sentAt = Date.now();
    const judgeName = draft.signedBy.trim() || link.jury[0] || 'Juez principal';
    const signedEntry = { ...entry, signedBy: judgeName, sentAt };
    const code = encodeActaCode(link, signedEntry);
    try {
      if (!apiConfigured || !link.tournamentId) throw new Error('El enlace no admite envío directo.');
      const submissionId = globalThis.crypto?.randomUUID?.() ?? ('acta_' + sentAt + '_' + Math.random().toString(36).slice(2, 12));
      await submitPublicActa({ submissionId, tournamentId: link.tournamentId, roundNumber: link.round.number,
        roundName: link.round.name, debateRef: link.debate, judgeName, code });
      setDraft((current) => ({ ...current, sentAt }));
      setSubmitted(true);
      setSending(false);
    } catch {
      setSending(false);
      setDraft((current) => ({ ...current, sentAt: null }));
      window.location.assign(whatsAppUrl(link.desk, actaCodeMessage(link, signedEntry, summary)));
    }
  };
  const sections = [...new Set(link.rules.rubric.map((item) => item.section))];

  /** Enter moves down the column of items, as on the paper. */
  const nextItem = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input[data-column="' + event.currentTarget.dataset.column + '"]')];
    inputs[inputs.indexOf(event.currentTarget) + 1]?.focus();
  };
  const itemClass = (text: string) => {
    if (!text.trim()) return '';
    const value = parseDecimal(text);
    return value === null || value < settings.itemMin || value > settings.itemMax || !Number.isInteger(value * 2) ? ' tab-input-error' : '';
  };
  const filled = (text: string | undefined) => parseDecimal(text ?? '') !== null;
  const itemsDone = draft.quick
    ? link.teams.every((team) => filled(draft.quickTotals[team.id]))
    : link.teams.every((team) => link.rules.rubric.every((item) => filled(draft.items[team.id]?.[item.id]) && !itemClass(draft.items[team.id]?.[item.id] ?? '')));
  const scores = link.teams.flatMap((team) => team.members.flatMap((member) => {
    const row = draft.speakers[team.id]?.[member.id];
    return SPEAKER_ROLES.filter((role) => row?.roles.includes(role)).map((role) => row?.scores?.[role] ?? row?.score);
  }));
  const scored = scores.filter(filled).length;
  const steps = [
    Boolean(draft.favor),
    ...(elimination ? [] : [itemsDone]),
    Boolean(draft.winner),
    ...(!elimination && link.rules.speakerScores ? [scores.length > 0 && scored === scores.length] : []),
  ];
  const stepsDone = steps.filter(Boolean).length;
  let stepNumber = 0;
  const step = (done: boolean) => <Step number={++stepNumber} done={done} />;

  if (submitted) {
    return <main className="acta-shell">
      <header className="acta-header">
        <p className="eyebrow">{link.tournament || 'Acta del jurado'}</p>
        <h1>{link.round.name}{link.venue ? ' · ' + link.venue : ''}</h1>
        <p className="acta-teams">{link.teams[0].name} <span>frente a</span> {link.teams[1].name}</p>
      </header>
      <section className="acta-card acta-sent" role="status">
        <CircleCheck size={30} />
        <h2>El acta ya ha sido enviada a tabulación</h2>
        <p>Este enlace ya no permite cumplimentar ni enviar otra acta para este debate.</p>
        <p>Si detectas algún error en el acta enviada, ponte en contacto con la mesa de tabulación.</p>
      </section>
    </main>;
  }

  return <main className="acta-shell">
    <header className="acta-header">
      <p className="eyebrow">{link.tournament || 'Acta del jurado'}</p>
      <h1>{link.round.name}{link.venue ? ' · ' + link.venue : ''}</h1>
      <p className="acta-teams">{link.teams[0].name} <span>frente a</span> {link.teams[1].name}</p>
      {link.jury.length > 0 && <p className="muted">Jurado: {link.jury[0]} (principal){link.jury.length > 1 ? ', ' + link.jury.slice(1).join(', ') : ''}</p>}
    </header>

    <div className="acta-topbar">
      <div><b>{link.venue || link.round.name}</b><span>{link.teams[0].name} – {link.teams[1].name}</span></div>
      <span className={'state-pill ' + (ready ? 'ready' : check.issues.length ? 'tab-invalid' : '')}>{ready ? 'Lista para enviar' : check.issues.length ? 'Revisa los errores' : stepsDone + ' de ' + steps.length + ' apartados'}</span>
      <i style={{ width: Math.round(stepsDone * 100 / steps.length) + '%' }} />
    </div>

    <section className="acta-card">
      <h2>{step(Boolean(draft.favor))}Postura (sorteada en la sala)</h2>
      <div className="acta-options">{link.teams.map((team) => <label key={team.id} className="acta-option"><input type="radio" name="favor" checked={draft.favor === team.id} onChange={() => edit((current) => ({ ...current, favor: team.id }))} />A favor: {team.name}</label>)}</div>
    </section>

    {!elimination && <section className="acta-card">
      <h2>{step(itemsDone)}Hoja de ítems ({formatNumber(settings.itemMin)}–{formatNumber(settings.itemMax)})</h2>
      <label className="acta-option"><input type="checkbox" checked={draft.quick} onChange={(event) => edit((current) => ({ ...current, quick: event.target.checked }))} />Solo los totales (sin el detalle de ítems)</label>
      {draft.quick && <p className="muted">Introduce los ítems totales de cada equipo sin descontar las faltas; estas se registran aparte.</p>}
      {draft.quick ? <div className="acta-pairs">{ordered.map((team) => <label key={team.id}><span>Total de {team.name}</span>
        <input inputMode="decimal" value={draft.quickTotals[team.id] ?? ''} onChange={(event) => edit((current) => ({ ...current, quickTotals: { ...current.quickTotals, [team.id]: event.target.value } }))} /></label>)}</div>
        : <div className="acta-items">
          <span />{ordered.map((team) => <b key={team.id}>{draft.favor ? (team.id === draft.favor ? 'A favor' : 'En contra') : team.name}</b>)}
          {sections.map((section) => <Fragment key={section}>
            <h3>{section}</h3>
            {link.rules.rubric.filter((item) => item.section === section).map((item) => <Fragment key={item.id}>
              <span title={DESCRIPTIONS.get(item.id)}>{item.name}{DESCRIPTIONS.get(item.id) && <small>{DESCRIPTIONS.get(item.id)}</small>}</span>
              {ordered.map((team) => <input key={team.id} className={itemClass(draft.items[team.id]?.[item.id] ?? '')} inputMode="decimal" data-column={team.id} onKeyDown={nextItem}
                aria-label={item.name + ' de ' + team.name} value={draft.items[team.id]?.[item.id] ?? ''}
                onChange={(event) => edit((current) => ({ ...current, items: { ...current.items, [team.id]: { ...current.items[team.id], [item.id]: event.target.value } } }))} />)}
            </Fragment>)}
          </Fragment>)}
          <b>Total</b>{ordered.map((team) => <b key={team.id}>{formatNumber(check.totals[team.id]?.gross ?? null)}</b>)}
        </div>}
    </section>}

    {!elimination && <section className="acta-card">
      <h2>{step(false)}Faltas y avisos</h2>
      <p className="muted">Anota todos los avisos y todas las faltas que se hayan producido durante el debate, también los que se acumulen para generar una falta leve o grave. No registres solo la penalización resultante: deben constar los avisos y las faltas originales.</p>
      {ordered.map((team) => {
        const penalty = draft.penalties[team.id] ?? { warnings: '', minors: '', majors: '' };
        const effective = effectivePenalties({ warnings: count(penalty.warnings), minors: count(penalty.minors), majors: count(penalty.majors), disqualified: false }, settings);
        const set = (field: keyof typeof penalty, value: string) => edit((current) => ({ ...current, penalties: { ...current.penalties, [team.id]: { ...penalty, [field]: value } } }));
        return <div key={team.id} className="acta-penalties">
          <b>{team.name}</b>
          <div className="acta-pairs three">
            {(['warnings', 'minors', 'majors'] as const).map((field) => <label key={field}><span>{field === 'warnings' ? 'Avisos' : field === 'minors' ? 'Leves' : 'Graves'}</span>
              <input inputMode="numeric" aria-label={(field === 'warnings' ? 'Avisos' : field === 'minors' ? 'Faltas leves' : 'Faltas graves') + ' de ' + team.name} value={penalty[field]} onChange={(event) => set(field, event.target.value)} placeholder="0" /></label>)}
          </div>
          <small className="muted">Cuentan como {effective.minors} leve(s) y {effective.majors} grave(s){effective.deduction ? ': −' + formatNumber(effective.deduction) + ' ítems' : ''}. Neto: <b>{formatNumber(check.totals[team.id]?.net ?? null)}</b></small>
          <label className="acta-inline"><span>Total de items después del descuento por faltas</span><input inputMode="decimal" value={draft.writtenTotals[team.id] ?? ''} onChange={(event) => edit((current) => ({ ...current, writtenTotals: { ...current.writtenTotals, [team.id]: event.target.value } }))} /></label>
        </div>;
      })}
    </section>}

    <section className="acta-card">
      <h2>{step(Boolean(draft.winner))}Equipo ganador (decisión del jurado)</h2>
      <div className="acta-options big">{link.teams.map((team) => <label key={team.id} className="acta-option"><input type="radio" name="winner" checked={draft.winner === team.id} onChange={() => edit((current) => ({ ...current, winner: team.id }))} />{team.name}</label>)}</div>
    </section>

    {!elimination && link.rules.speakerScores && <section className="acta-card">
      <h2>{step(scores.length > 0 && scored === scores.length)}Puntos de orador ({formatNumber(settings.speakerScoreMin)}–{formatNumber(settings.speakerScoreMax)})</h2>
      {ordered.map((team) => <div key={team.id} className="acta-speakers">
        <b>{team.name}</b>
        {team.members.map((member) => {
          const row = draft.speakers[team.id]?.[member.id] ?? { scores: {}, roles: [] };
          const set = (patch: Partial<typeof row>) => edit((current) => ({ ...current, speakers: { ...current.speakers, [team.id]: { ...current.speakers[team.id], [member.id]: { ...row, ...patch } } } }));
          const setRole = (role: SpeakerRole, checked: boolean) => edit((current) => {
            const teamRows = current.speakers[team.id] ?? {};
            const selected = teamRows[member.id] ?? row;
            return { ...current, speakers: { ...current.speakers, [team.id]: {
              ...Object.fromEntries(Object.entries(teamRows).map(([id, speaker]) => [id, id === member.id
                ? { ...speaker, roles: checked ? [...speaker.roles.filter((item) => item !== role), role] : speaker.roles.filter((item) => item !== role), scores: checked ? speaker.scores : Object.fromEntries(Object.entries(speaker.scores ?? {}).filter(([key]) => key !== role)) }
                : checked ? { ...speaker, roles: speaker.roles.filter((item) => item !== role) } : speaker])),
              ...(!teamRows[member.id] ? { [member.id]: { ...selected, roles: checked ? [...selected.roles.filter((item) => item !== role), role] : selected.roles.filter((item) => item !== role), scores: checked ? selected.scores : Object.fromEntries(Object.entries(selected.scores ?? {}).filter(([key]) => key !== role)) } } : {}),
            } } };
          });
          return <div key={member.id} className="acta-speaker">
            <b>{member.name}</b>
            <div className="acta-roles">{SPEAKER_ROLES.map((role) => <div className="acta-role-score" key={role}>
              <label><input type="checkbox" checked={row.roles.includes(role)} aria-label={ROLE_LABELS[role] + ': ' + member.name}
                onChange={(event) => setRole(role, event.target.checked)} />{ROLE_LABELS[role]}</label>
              {row.roles.includes(role) && <input className="acta-score-input" inputMode="decimal" placeholder="0–10" aria-label={'Nota de ' + member.name + ' · ' + ROLE_LABELS[role]} value={row.scores?.[role] ?? row.score ?? ''} onChange={(event) => set({ scores: { ...row.scores, [role]: event.target.value } })} />}
            </div>)}</div>
          </div>;
        })}
      </div>)}
    </section>}

    <section className="acta-card">
      <h2>{step(false)}Notas y firma</h2>
      <textarea rows={3} aria-label="Notas del acta" value={draft.notes} placeholder="Incidencias, observaciones del jurado…" onChange={(event) => edit((current) => ({ ...current, notes: event.target.value }))} />
      <label className="acta-inline"><span>Firma (juez principal)</span><input aria-label="Firma" value={draft.signedBy} onChange={(event) => edit((current) => ({ ...current, signedBy: event.target.value }))} /></label>
    </section>

    <section className="acta-card acta-send">
      <h2>{step(ready)}Revisar y enviar</h2>
      <dl className="acta-summary">
        <div><dt>Ganador</dt><dd>{entry.winner ? teamName(entry.winner) : <em>sin declarar</em>}</dd></div>
        {!elimination && <div><dt>Ítems netos</dt><dd>{ordered.map((team) => team.name + ': ' + formatNumber(check.totals[team.id]?.net ?? null)).join(' · ')}</dd></div>}
        <div><dt>Postura</dt><dd>{draft.favor ? 'A favor: ' + teamName(draft.favor) : <em>sin marcar</em>}</dd></div>
        {!elimination && link.rules.speakerScores && <div><dt>Oradores</dt><dd>{scored === scores.length ? 'Todos con nota' : <em>{scored} de {scores.length} con nota</em>}</dd></div>}
        <div><dt>Firma</dt><dd>{draft.signedBy.trim() || <em>sin firma</em>}</dd></div>
      </dl>
      {check.issues.length > 0 && <ul className="tab-problems">{check.issues.map((issue) => <li key={issue} className="error">{issue}</li>)}</ul>}
      {check.missing.length > 0 && <ul className="tab-problems">{check.missing.map((item) => <li key={item} className="warning">{item}</li>)}</ul>}
      {missingSpeakerRoles.length > 0 && <ul className="tab-problems">{missingSpeakerRoles.map((item) => <li key={item} className="warning">{item}</li>)}</ul>}
      {ready && check.warnings.length > 0 && <ul className="tab-problems">{compactActaWarnings(check.warnings).map((item) => <li key={item} className="warning">{item}</li>)}</ul>}
      {draft.sentAt && <p className="acta-sent"><CircleCheck size={16} /> Enviada a las {new Date(draft.sentAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}. Si necesitas corregirla, contacta con la mesa.</p>}
      <button type="button" className="button primary acta-send-button" disabled={!ready || sending} onClick={() => void sendActa()}>
        {sending ? <><span className="acta-loading-spinner" aria-hidden="true" /> Guardando acta…</> : <><Send size={18} /> Enviar acta</>}
      </button>
      {ready && <button type="button" className="text-button" onClick={() => void copyText(message).then((ok) => setCopied(ok))}><Copy size={14} /> {copied ? 'Mensaje copiado: pégalo en el chat de la mesa' : 'Copiar el mensaje'}</button>}
      <p className="muted">El acta se guarda en el servidor para que aparezca en Tabulación. Si no se puede confirmar el guardado, se abrirá WhatsApp para enviarla a la mesa. El papel firmado sigue siendo el acta oficial.</p>
    </section>
  </main>;
}
