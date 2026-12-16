import { AsyncLocalStorage } from 'node:async_hooks';
import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Observable, from } from 'rxjs';
import { mergeMap } from 'rxjs/operators';

/**
 * Nom du patient lu en temps réel à l'Accueil.
 *
 * L'Accueil est la seule source du nom : ce service n'en garde pas de copie à
 * jour. Avant d'envoyer une réponse, l'intercepteur repère les objets qui
 * portent un identifiant de patient, demande leurs noms actuels à l'Accueil en
 * un seul appel (POST /accueil/patients/noms, avec le jeton de l'utilisateur)
 * et remplace les champs de nom. Si l'Accueil ne répond pas, la réponse part
 * telle quelle.
 */
export type RegleNom = {
  /** Champ qui contient l'identifiant Accueil du patient. */
  id: string;
  /** Champs à remplir : valeur = modèle, avec {nom} et {prenom}. */
  champs: Record<string, string>;
  /** Ne s'applique que si l'objet possède aussi ce champ (évite les faux positifs). */
  siPresent?: string;
  /** Ne s'applique pas si l'objet possède ce champ. */
  siAbsent?: string;
};

/**
 * Règles communes à tous les services : formes sous lesquelles un patient
 * apparaît dans les réponses. Un identifiant qui n'est pas celui d'un patient
 * de l'Accueil (utilisateur, ordonnance…) n'est jamais modifié.
 */
export const REGLES_COMMUNES: RegleNom[] = [
  { id: 'patient_record', champs: { patient_name: '{nom} {prenom}' }, siPresent: 'patient_name' },
  { id: 'patient_id', champs: { patient_name: '{nom} {prenom}' }, siPresent: 'patient_name' },
  { id: 'patientId', champs: { patient_name: '{nom} {prenom}' }, siPresent: 'patient_name' },
  { id: 'patientId', champs: { patientName: '{nom} {prenom}' }, siPresent: 'patientName' },
  { id: 'patientId', champs: { patientNom: '{nom}', patientPrenom: '{prenom}' }, siPresent: 'patientPrenom' },
  { id: 'patientId', champs: { patientNom: '{prenom} {nom}' }, siPresent: 'patientNom', siAbsent: 'patientPrenom' },
  { id: 'patientId', champs: { patientLastName: '{nom}', patientFirstName: '{prenom}' }, siPresent: 'patientLastName' },
  { id: 'patientId', champs: { 'patientInfo.nom': '{nom}', 'patientInfo.prenom': '{prenom}', 'patientInfo.nomComplet': '{nom} {prenom}' }, siPresent: 'patientInfo' },
  { id: 'patientId', champs: { 'patient.nom': '{nom}', 'patient.prenom': '{prenom}' }, siPresent: 'patient' },
  { id: 'id', champs: { nom: '{nom}', prenom: '{prenom}' }, siPresent: 'prenom' },
  // Nom complet calculé à partir d'une ancienne copie (16/12/2026 : ancien nom resté affiché à l'Anapath).
  { id: 'id', champs: { nomComplet: '{nom} {prenom}' }, siPresent: 'nomComplet' },
  { id: 'patientId', champs: { nomComplet: '{nom} {prenom}' }, siPresent: 'nomComplet' },
  { id: 'numeroDossier', champs: { nom: '{nom}', prenom: '{prenom}' }, siPresent: 'prenom' },
];

export type NomPatient = { nom: string; prenom: string };

function baseAccueil(): string {
  const raw = (process.env.GATEWAY_URL || process.env.GATEWAY_API_URL || process.env.GATEWAY_BASE_URL || '').trim();
  if (!raw) return '';
  try {
    return `${new URL(raw).origin}/accueil`;
  } catch {
    return '';
  }
}

/** Jeton de la requête en cours, pour appeler l'Accueil depuis un service. */
const contexte = new AsyncLocalStorage<string | undefined>();
export function authorizationCourante(): string | undefined {
  return contexte.getStore();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Noms actuels de plusieurs patients (un seul appel). */
export async function nomsPatients(ids: string[], authorization: string | undefined = authorizationCourante()): Promise<Map<string, NomPatient>> {
  const res = new Map<string, NomPatient>();
  const uniques = [...new Set(ids.filter((x) => UUID.test(x)))];
  const base = baseAccueil();
  if (!uniques.length || !base) return res;
  for (let i = 0; i < uniques.length; i += 500) {
    const r = await fetch(`${base}/patients/noms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body: JSON.stringify({ ids: uniques.slice(i, i + 500) }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`Accueil /patients/noms : ${r.status}`);
    for (const p of (await r.json()) as Array<{ id: string; nom: string; prenom: string }>) res.set(p.id, { nom: p.nom ?? '', prenom: p.prenom ?? '' });
  }
  return res;
}

/** Identifiants des patients dont le nom contient le texte (recherche par nom). */
export async function rechercherPatientsParNom(q: string, authorization: string | undefined = authorizationCourante()): Promise<string[]> {
  const base = baseAccueil();
  if (!base || String(q ?? '').trim().length < 2) return [];
  const r = await fetch(`${base}/patients/noms/recherche?q=${encodeURIComponent(q.trim())}`, {
    headers: authorization ? { Authorization: authorization } : {},
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`Accueil /patients/noms/recherche : ${r.status}`);
  return (await r.json()) as string[];
}

export function formaterNom(modele: string, p: NomPatient): string {
  return modele.replace('{nom}', p.nom).replace('{prenom}', p.prenom).replace(/\s+/g, ' ').trim();
}

function parcourir(v: unknown, visite: (o: Record<string, unknown>) => void, prof = 0): void {
  if (!v || typeof v !== 'object' || prof > 12) return;
  if (Array.isArray(v)) {
    for (const x of v) parcourir(x, visite, prof + 1);
    return;
  }
  if (v instanceof Date || Buffer.isBuffer(v)) return;
  const o = v as Record<string, unknown>;
  visite(o);
  for (const k of Object.keys(o)) parcourir(o[k], visite, prof + 1);
}

/** Remplace les noms dans une donnée quelconque selon les règles. */
export async function appliquerNomsPatients(data: unknown, regles: RegleNom[], authorization?: string): Promise<unknown> {
  const cibles: Array<[Record<string, unknown>, RegleNom, string]> = [];
  parcourir(data, (o) => {
    for (const r of regles) {
      const id = o[r.id];
      if (typeof id !== 'string' || !UUID.test(id)) continue;
      if (r.siPresent && !(r.siPresent in o)) continue;
      if (r.siAbsent && r.siAbsent in o) continue;
      cibles.push([o, r, id]);
    }
  });
  if (!cibles.length) return data;
  const noms = await nomsPatients(cibles.map((c) => c[2]), authorization);
  for (const [o, r, id] of cibles) {
    const p = noms.get(id);
    if (!p) continue;
    for (const [champ, modele] of Object.entries(r.champs)) {
      const [racine, sous] = champ.split('.');
      if (sous) {
        const cont = o[racine];
        if (cont && typeof cont === 'object' && !Array.isArray(cont)) (cont as Record<string, unknown>)[sous] = formaterNom(modele, p);
      } else if (o[champ] === undefined || o[champ] === null || typeof o[champ] === 'string') o[champ] = formaterNom(modele, p);
    }
  }
  return data;
}

@Injectable()
export class NomsPatientsInterceptor implements NestInterceptor {
  private readonly logger = new Logger('NomsPatients');
  constructor(private readonly regles: RegleNom[] = REGLES_COMMUNES) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const authorization: string | undefined = req?.headers?.authorization;
    // Le traitement de la route s'exécute à l'abonnement : on l'enveloppe pour
    // que rechercherPatientsParNom() retrouve le jeton de l'utilisateur.
    return new Observable((abonne) =>
      contexte.run(authorization, () =>
        next
          .handle()
          .pipe(
            mergeMap((data) =>
              from(
                appliquerNomsPatients(data, this.regles, authorization).catch((e) => {
                  this.logger.warn(`Noms des patients non relus à l'Accueil : ${e instanceof Error ? e.message : e}`);
                  return data;
                }),
              ),
            ),
          )
          .subscribe(abonne),
      ),
    );
  }
}
