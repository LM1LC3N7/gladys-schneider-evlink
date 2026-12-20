// -----------------------------------------------------------------------------
// Runtime texts (English and French): device and feature names, the status of
// the integration, the answers of the buttons and the command errors. Never a
// value typed by the user (an address typed wrong is shown by its length) nor
// anything received from the charger but short checked values (model,
// reference, firmware, numbers).
// -----------------------------------------------------------------------------

import { ROLE as R } from './constants.js';

const both = (en, fr) => ({ en, fr });

/** One language of a `{ en, fr }` text. */
export const word = (value, language) => (language === 'en' ? value.en : value.fr);

/** Two texts one after the other, in both languages. */
export const join = (a, b) => both(`${a.en} ${b.en}`, `${a.fr} ${b.fr}`);

/** "45 s", "5 min", "2 h", in both languages. */
export function age(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) return both(`${seconds} s`, `${seconds} s`);
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return both(`${minutes} min`, `${minutes} min`);
  const hours = Math.round(minutes / 60);
  return both(`${hours} h`, `${hours} h`);
}

export const DEVICE_NAME = both('EVlink charger', 'Borne EVlink');

export const FEATURE_NAMES = {
  [R.STATUS]: both('Charge point status', 'État de la borne'),
  [R.CONNECTOR]: both('Connector', 'Connecteur'),
  [R.CHARGING_STATE]: both('Charging state', 'État de la charge'),
  [R.PLUGGED]: both('Vehicle plugged in', 'Véhicule branché'),
  [R.ERROR]: both('Error', 'Erreur'),
  [R.POWER]: both('Charging power', 'Puissance de charge'),
  [R.CURRENT_L1]: both('Current L1', 'Courant L1'),
  [R.CURRENT_L2]: both('Current L2', 'Courant L2'),
  [R.CURRENT_L3]: both('Current L3', 'Courant L3'),
  [R.VOLTAGE_L1]: both('Voltage L1', 'Tension L1'),
  [R.VOLTAGE_L2]: both('Voltage L2', 'Tension L2'),
  [R.VOLTAGE_L3]: both('Voltage L3', 'Tension L3'),
  [R.ENERGY_INDEX]: both('Energy meter', 'Compteur d’énergie'),
  [R.STOP]: both('Stop charging', 'Arrêter la charge'),
  [R.SUSPEND]: both('Suspend charging', 'Suspendre la charge'),
  [R.RESTART]: both('Restart charging', 'Reprendre la charge'),
  [R.AVAILABLE]: both('Make available', 'Rendre disponible'),
  [R.UNAVAILABLE]: both('Make unavailable', 'Rendre indisponible'),
  [R.REBOOT]: both('Restart the charger', 'Redémarrer la borne'),
};

const kwh = (value) => `${Math.round(value * 1000) / 1000} kWh`;

/** "model / reference" of an identity, the parts known only. */
const named = (id) => [id?.model, id?.reference].filter(Boolean).join(' / ') || '?';

export const T = {
  noHost: both(
    'Enter the IP address of the EVlink charger in the configuration.',
    'Saisissez l’adresse IP de la borne EVlink dans la configuration.',
  ),
  invalid: (length) =>
    both(
      `The address typed (${length} characters) is not a valid IPv4 address or host name.`,
      `L’adresse saisie (${length} caractères) n’est pas une adresse IPv4 ou un nom d’hôte valide.`,
    ),
  badChargerId: both(
    'The charger id must be 1 to 32 lower-case letters, digits or -, without - at either end.',
    'L’identifiant de la borne doit compter 1 à 32 lettres minuscules, chiffres ou -, sans - au début ni à la fin.',
  ),
  configUnreadable: both(
    'The configuration could not be read from Gladys: tried again every 30 s.',
    'La configuration n’a pas pu être lue depuis Gladys : nouvel essai toutes les 30 s.',
  ),
  connecting: both('Connecting to the charger…', 'Connexion à la borne…'),
  waiting: (wait) =>
    both(
      `Next read of the charger in ${wait.en}.`,
      `Prochaine lecture de la borne dans ${wait.fr}.`,
    ),
  lastRead: (ago) => both(`Last read ${ago.en} ago.`, `Dernière lecture il y a ${ago.fr}.`),
  unreachable: (address, wait) =>
    both(
      `The charger does not answer on Modbus TCP at ${address} (Modbus enabled in eSetup? right address?). Next try in ${wait.en}.`,
      `La borne ne répond pas en Modbus TCP à l’adresse ${address} (Modbus activé dans eSetup ? bonne adresse ?). Nouvel essai dans ${wait.fr}.`,
    ),
  failing: (reason, wait) =>
    both(
      `Reading the charger failed (${reason}). Next try in ${wait.en}.`,
      `La lecture de la borne a échoué (${reason}). Nouvel essai dans ${wait.fr}.`,
    ),
  otherCharger: (kept, seen) =>
    both(
      `Another charger answers at this address (${named(seen)}, kept: ${named(kept)}): nothing is published nor sent but a stop. "Accept this charger" (two clicks) keeps it for this device; another charger id makes a new device.`,
      `Une autre borne répond à cette adresse (${named(seen)}, retenue : ${named(kept)}) : rien n’est publié ni envoyé, sauf un arrêt. « Accepter cette borne » (deux clics) la garde pour cet appareil ; un autre identifiant de borne crée un nouvel appareil.`,
    ),
  connected: (chargerId, v) => {
    const parts = [];
    if (v[R.STATUS]) parts.push(v[R.STATUS]);
    if (v[R.POWER] !== undefined) parts.push(`${v[R.POWER]} W`);
    const about = [v.model, v.reference].filter(Boolean).join(', ');
    const fw = v.firmware ? `firmware ${v.firmware}` : '';
    const detail = [about, fw].filter(Boolean).join(', ');
    return both(
      `Connected to the charger "${chargerId}"${detail ? ` (${detail})` : ''}: ${parts.join(', ') || 'no state read'}.`,
      `Connecté à la borne « ${chargerId} »${detail ? ` (${detail.replace('firmware', 'micrologiciel')})` : ''} : ${parts.join(', ') || 'aucun état lu'}.`,
    );
  },
  missingBlocks: (list) => both(`Not read this time: ${list}.`, `Non lu cette fois : ${list}.`),
  identityUnread: both(
    'The model and commercial reference could not be read yet: the commands other than the stop are refused until they are.',
    'Le modèle et la référence commerciale n’ont pas encore pu être lus : les commandes autres que l’arrêt sont refusées tant qu’ils ne le sont pas.',
  ),
  identityNotKept: both(
    'The model and reference are not kept while /data is not read: the commands other than the stop are refused.',
    'Le modèle et la référence ne sont pas retenus tant que /data n’est pas lu : les commandes autres que l’arrêt sont refusées.',
  ),
  stopWaiting: (since) =>
    both(
      `A stop could not reach the charger yet (for ${since.en}): tried again every 5 s, for 10 minutes at most.`,
      `Un arrêt n’a pas encore pu atteindre la borne (depuis ${since.fr}) : réessayé toutes les 5 s, pendant 10 minutes au plus.`,
    ),
  stopHeld: (since, resends) =>
    both(
      `A stop is not seen applied yet (for ${since.en}, written again ${resends} time(s)): checked every 5 s, written again up to 3 times while the same charge is read without a gap.`,
      `Un arrêt n’est pas encore vu appliqué (depuis ${since.fr}, réécrit ${resends} fois) : vérifié toutes les 5 s, réécrit jusqu’à 3 fois tant que la même charge est lue sans interruption.`,
    ),
  stopGivenUp: both(
    'The charger kept charging after the stop was written 4 times: check the charger (does it accept remote commands?).',
    'La borne a continué de charger après 4 écritures de l’arrêt : vérifiez la borne (accepte-t-elle les commandes à distance ?).',
  ),
  stopUnseen: both(
    'A stop was sent, but the state of the charger could not be read for 10 minutes after it: check the charger.',
    'Un arrêt a été envoyé, mais l’état de la borne n’a pas pu être lu pendant les 10 minutes suivantes : vérifiez la borne.',
  ),
  stopInterrupted: both(
    'A charge is running after a gap in the reads since the stop (the charger unreachable, a restart or a state unknown): it may be a new charge, so the stop is not written again. Click "Stop charging" again if needed.',
    'Une charge est en cours après une interruption des lectures depuis l’arrêt (borne injoignable, redémarrage ou état inconnu) : ce peut être une nouvelle charge, l’arrêt n’est donc pas réécrit. Cliquez à nouveau sur « Arrêter la charge » si besoin.',
  ),
  dataRetry: both(
    '/data/schneider-evlink-state.json cannot be read yet (unreadable or too slow): never overwritten, read again every 10 s; nothing is kept meanwhile.',
    '/data/schneider-evlink-state.json n’a pas encore pu être lu (illisible ou trop lent) : jamais écrasé, relu toutes les 10 s ; rien n’est retenu en attendant.',
  ),
  dataCorrupt: both(
    '/data/schneider-evlink-state.json is not a valid state file: never overwritten. Restore it, or delete it to start afresh (the stops and the identity it keeps are then lost); it is read again every 10 s.',
    '/data/schneider-evlink-state.json n’est pas un fichier d’état valide : jamais écrasé. Restaurez-le, ou supprimez-le pour repartir de zéro (les arrêts et l’identité qu’il garde sont alors perdus) ; il est relu toutes les 10 s.',
  ),
  stopExpired: both(
    'A stop could not reach the charger for 10 minutes: given up (it never stops a later charge).',
    'Un arrêt n’a pas pu atteindre la borne pendant 10 minutes : abandonné (il n’arrête jamais une charge suivante).',
  ),
  indexHeld: (held) =>
    both(
      `The energy meter ${held.direction === 'down' ? 'dropped' : 'jumped'} from ${kwh(held.from)} to ${kwh(held.to)}: held back, "Accept the held index" takes it.`,
      `Le compteur d’énergie a ${held.direction === 'down' ? 'baissé' : 'sauté'} de ${kwh(held.from)} à ${kwh(held.to)} : retenu, « Accepter l’index retenu » le prend.`,
    ),
  accept: {
    nothing: both('No index is held back.', 'Aucun index n’est retenu.'),
    confirm: (held) => {
      const list = held.map((h) => `${kwh(h.from)} → ${kwh(h.to)}`).join(', ');
      return both(
        `Held back: ${list}. Click again within 5 minutes (after 3 s) to accept it.`,
        `Retenu : ${list}. Cliquez à nouveau dans les 5 minutes (après 3 s) pour l’accepter.`,
      );
    },
    done: (accepted, skipped) =>
      accepted.length > 0
        ? both('Index accepted.', 'Index accepté.')
        : both(
            `Not accepted: the value held changed since the first click (${skipped.length}).`,
            `Non accepté : la valeur retenue a changé depuis le premier clic (${skipped.length}).`,
          ),
  },
  charger: {
    nothing: both(
      'The charger read is the one kept: nothing to accept.',
      'La borne lue est celle retenue : rien à accepter.',
    ),
    unreadable: both(
      'The model or the reference of the charger read now is unknown: nothing accepted.',
      'Le modèle ou la référence de la borne lue maintenant est inconnu : rien d’accepté.',
    ),
    confirm: (seen) =>
      both(
        `Read now: ${named(seen)}. Click again within 5 minutes (after 3 s) to keep this charger for this device.`,
        `Lue maintenant : ${named(seen)}. Cliquez à nouveau dans les 5 minutes (après 3 s) pour garder cette borne pour cet appareil.`,
      ),
    done: both('Charger accepted.', 'Borne acceptée.'),
    notSaved: both(
      'Charger accepted for now, but /data could not be written: it is asked again after a restart.',
      'Borne acceptée pour l’instant, mais /data n’a pas pu être écrit : à refaire après un redémarrage.',
    ),
  },
};

export const ERRORS = {
  readOnly: both('This feature is read only.', 'Cette fonction est en lecture seule.'),
  noHost: T.noHost,
  badValue: both('Unexpected value.', 'Valeur inattendue.'),
  disabled: both(
    'This command is disabled: enable "Allow the other commands" in the configuration (stopping the charge needs nothing).',
    'Cette commande est désactivée : activez « Autoriser les autres commandes » dans la configuration (l’arrêt de la charge n’en a pas besoin).',
  ),
  stopRunning: both(
    'A stop is being sent or is not seen applied yet: try again in a minute.',
    'Un arrêt est en cours d’envoi ou n’est pas encore vu appliqué : réessayez dans une minute.',
  ),
  busy: both('Too many commands waiting.', 'Trop de commandes en attente.'),
  queued: both(
    'Still waiting for its turn on the charger: it goes within 15 s or not at all.',
    'Toujours en attente de son tour sur la borne : part dans les 15 s ou pas du tout.',
  ),
  sentUnconfirmed: (reason) =>
    both(
      `Sent, without confirmation (${reason}): the next reads will show it.`,
      `Envoyée, sans confirmation (${reason}) : les prochaines lectures le montreront.`,
    ),
  noAnswerYet: both('no answer yet', 'pas encore de réponse'),
  notShownYet: both('the charger does not show it yet', 'la borne ne le montre pas encore'),
  readBackFailed: (reason) =>
    both(
      `the write was answered, the state could not be read back: ${reason}`,
      `l’écriture a été acquittée, l’état n’a pas pu être relu : ${reason}`,
    ),
  atSessionEnd: both(
    'the charger becomes unavailable at the end of the charge',
    'la borne devient indisponible à la fin de la charge',
  ),
  rebooting: both('the charger restarts', 'la borne redémarre'),
  tooSlow: both(
    'The charger answered too slowly: nothing sent.',
    'La borne a répondu trop lentement : rien envoyé.',
  ),
  protectMeanwhile: both(
    'A stop was clicked meanwhile: nothing sent.',
    'Un arrêt a été demandé entre-temps : rien envoyé.',
  ),
  configChanged: both(
    'The configuration changed meanwhile: nothing sent.',
    'La configuration a changé entre-temps : rien envoyé.',
  ),
  notSent: (reason) => both(`Nothing sent (${reason}).`, `Rien envoyé (${reason}).`),
  refused: (reason) =>
    both(`Refused by the charger (${reason}).`, `Refusée par la borne (${reason}).`),
  unknownState: (reason) =>
    both(
      `The state of the charger could not be read (${reason}): nothing sent.`,
      `L’état de la borne n’a pas pu être lu (${reason}) : rien envoyé.`,
    ),
  unknownIdentity: both(
    'The model and commercial reference of the charger could not be read or are not known yet: nothing sent.',
    'Le modèle et la référence commerciale de la borne n’ont pas pu être lus ou ne sont pas encore connus : rien envoyé.',
  ),
  otherDevice: both(
    'Another charger answers at this address: nothing sent.',
    'Une autre borne répond à cette adresse : rien envoyé.',
  ),
  unknownValue: both(
    'The state of the charger is unknown: nothing sent.',
    'L’état de la borne est inconnu : rien envoyé.',
  ),
  noSession: both(
    'No charge is running: nothing sent.',
    'Aucune charge n’est en cours : rien envoyé.',
  ),
  notSuspended: both(
    'The charge is not suspended by the charger: nothing sent.',
    'La charge n’est pas suspendue par la borne : rien envoyé.',
  ),
  stopPending: both(
    'The stop could not leave yet (charger unreachable): kept and tried again every 5 s, for 10 minutes at most.',
    'L’arrêt n’a pas encore pu partir (borne injoignable) : gardé et réessayé toutes les 5 s, pendant 10 minutes au plus.',
  ),
  stopUnconfirmed: (reason) =>
    both(
      `Stop sent, without confirmation (${reason}): checked every 5 s, written again up to 3 times while the same charge is read without a gap.`,
      `Arrêt envoyé, sans confirmation (${reason}) : vérifié toutes les 5 s, réécrit jusqu’à 3 fois tant que la même charge est lue sans interruption.`,
    ),
  stopRefused: (reason) =>
    both(
      `The charger refused the stop (${reason}): checked every 5 s, written again up to 3 times while the same charge is read without a gap.`,
      `La borne a refusé l’arrêt (${reason}) : vérifié toutes les 5 s, réécrit jusqu’à 3 fois tant que la même charge est lue sans interruption.`,
    ),
};
