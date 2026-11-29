// -----------------------------------------------------------------------------
// Broadlink integration logic, independent from the SDK wiring (index.js) so
// it can be unit-tested with a fake Gladys object and fake device clients.
// -----------------------------------------------------------------------------

import { createLogger, DEVICE_TRANSPORTS } from '@gladysassistant/integration-sdk';
import { sendCode } from './broadlink/commands.js';
import { RF_PROTOCOLS } from './broadlink/models.js';
import { BroadlinkDeviceError, BroadlinkProtocolError, formatMac } from './broadlink/protocol.js';
import { isNoAnswerError } from './broadlink/udp.js';
import { CodeStore, parseCode } from './codes.js';
import { gladysPollFrequency, normalizeConfig } from './config.js';
import { buildDiscoveredDevices, deviceName, getBlueprint } from './devices/index.js';
import { discoverDevices } from './discovery.js';
import { learnIrCode, learnRfCode } from './learning.js';
import { DeviceRegistry } from './registry.js';
import { buildRemoteWidget, WIDGET_ACTIONS, WIDGETS } from './widgets.js';

const logger = createLogger({ name: 'broadlink' });

// Manifest `actions` key -> BroadlinkIntegration method (see index.js).
export const ACTIONS = {
  list_devices: 'listDevices',
  learn_code: 'learnCode',
  import_code: 'importCode',
  send_code: 'sendCode',
  list_codes: 'listCodes',
  delete_code: 'deleteCode',
};

// Manifest `scene_actions` key -> BroadlinkIntegration method (Gladys >= 5.1).
export const SCENE_ACTIONS = {
  send_code: 'sendCode',
};

// Manifest `scene_triggers` keys, fired with publishSceneEvent. Stored in the
// users' scenes: never rename one (a renamed key is a removed trigger).
export const SCENE_TRIGGERS = {
  WIDGET_BUTTON_PRESSED: 'widget_button_pressed',
};

// Manifest `widgets` key -> [content method, action method] (Gladys >= 5.1).
export const WIDGET_HANDLERS = {
  [WIDGETS.REMOTE]: ['remoteWidget', 'remoteWidgetAction'],
};

// A device that stops answering has often only changed address (a DHCP lease
// renewed after a router reboot): one scan finds it again. Not more often than
// this, so an unplugged device does not keep the network busy.
export const RESCAN_MIN_INTERVAL_MS = 10 * 60 * 1000;
// Wait a little before scanning: the command that failed is acked first, and a
// device that is rebooting has time to come back.
export const RESCAN_DELAY_MS = 30 * 1000;

const DISCOVERY_HINT = {
  en: 'Open the Discover tab to add or update the device.',
  fr: "Ouvrez l'onglet Découverte pour ajouter ou mettre à jour l'appareil.",
  de: 'Öffne den Tab „Entdecken“, um das Gerät hinzuzufügen oder zu aktualisieren.',
  es: 'Abra la pestaña «Descubrir» para añadir o actualizar el dispositivo.',
};

export class BroadlinkIntegration {
  /**
   * @param {object} gladys SDK instance (or a fake one in tests)
   * @param {{ registry?: DeviceRegistry, codes?: CodeStore,
   *           discover?: typeof discoverDevices, learning?: object,
   *           now?: () => number, rescanDelayMs?: number }} [deps]
   */
  constructor(gladys, deps = {}) {
    this.gladys = gladys;
    this.registry = deps.registry ?? new DeviceRegistry();
    this.codes = deps.codes ?? new CodeStore();
    this.discover = deps.discover ?? discoverDevices;
    this.learning = deps.learning ?? {};
    this.config = normalizeConfig();
    // mac -> last transport published ('local' | 'unreachable').
    this.transports = new Map();
    this.now = deps.now ?? (() => Date.now());
    // Last effective read of each device (mac -> ms), to honour an interval
    // longer than the one-minute Gladys tick.
    this.lastPollAt = new Map();
    this.lastRescanAt = null;
    this.rescan = null;
    this.rescanDelayMs = deps.rescanDelayMs ?? RESCAN_DELAY_MS;
  }

  setConfig(raw) {
    this.config = normalizeConfig(raw);
    // A new interval applies from the next tick.
    this.lastPollAt.clear();
  }

  get context() {
    return { config: this.config, codes: this.codes };
  }

  /** Register the devices already created in Gladys (from their params). */
  loadCreatedDevices(devices = []) {
    for (const device of devices) this.registry.upsertFromGladysDevice(device);
  }

  /**
   * A device was just created (or updated) in Gladys: register it and read it
   * at once. Gladys drops the states published before the device existed, so
   * waiting for the next poll left it on "no recent value" for up to a whole
   * interval — and a device deleted then re-created kept its old `lastPollAt`,
   * which made that first poll a skipped one too.
   * Never throws: a device that does not answer right now is not a reason to
   * fail its creation; the regular polls take over.
   */
  async refreshCreatedDevice(device) {
    try {
      this.loadCreatedDevices([device]);
      const info = this.registry.findByGladysDevice(this.gladys, device);
      if (!info) return;
      this.lastPollAt.delete(info.mac);
      await this.onPoll(device);
    } catch (err) {
      logger.warn(`First read of ${device.external_id} failed: ${err.message}`);
    }
  }

  /** Scan the network, detect the optional features, then publish. */
  async scan() {
    const found = await this.discover(this.gladys, this.config);
    const transports = [];
    for (const hello of found) {
      const info = this.registry.upsert(hello);
      if (!info) {
        logger.warn(
          `Unsupported Broadlink product 0x${hello.devtype.toString(16)} at ${hello.ip}, ignored`,
        );
        continue;
      }
      if (info.locked) {
        logger.warn(
          `${deviceName(info)} (${info.ip}) is locked: unlock it in the Broadlink app to control it`,
        );
        continue;
      }
      try {
        const capabilities = await getBlueprint(info).probe(this.registry.getClient(info), info);
        this.registry.setCapabilities(info.mac, capabilities);
        transports.push([info, true]);
      } catch (err) {
        logger.warn(`Cannot probe ${deviceName(info)} (${info.ip}): ${err.message}`);
        transports.push([info, false]);
      }
    }
    logger.info(`${found.length} Broadlink device(s) found`);
    await this.publish();
    await this.publishTransports(transports, { force: true });
    return found.length;
  }

  /**
   * Transport badge shown by Gladys on the device cards: Broadlink is
   * local-only, so a device is either 'local' (it answers) or 'unreachable'.
   * Only changes are sent, unless `force` is set (after a scan).
   * @param {Array<[import('./registry.js').DeviceInfo, boolean]>} entries
   */
  async publishTransports(entries, { force = false } = {}) {
    const changed = [];
    for (const [info, reachable] of entries) {
      const transport = reachable ? DEVICE_TRANSPORTS.LOCAL : DEVICE_TRANSPORTS.UNREACHABLE;
      if (!force && this.transports.get(info.mac) === transport) continue;
      this.transports.set(info.mac, transport);
      changed.push({ external_id: this.gladys.externalIds(info.kind, info.mac).device, transport });
    }
    if (changed.length === 0) return;
    try {
      await this.gladys.publishTransports(changed);
    } catch (err) {
      // A badge is cosmetic: never fail a command because of it.
      logger.warn(`publishTransports failed: ${err.message}`);
    }
  }

  /**
   * Run a device operation and keep its transport badge up to date: any
   * answer (even a device error) means 'local', no answer means 'unreachable'.
   *
   * Only a missing answer is worth a rescan. An answer that cannot be parsed
   * (short packet, bad checksum) came FROM the device at the address we know:
   * flagging it unreachable and scanning the whole network for it again would
   * be wrong, and repeated on every poll while the glitch lasts. Any other
   * failure (a bug, an unknown feature) says nothing about the device: the
   * badge is left as it is.
   */
  async track(info, operation) {
    try {
      const result = await operation();
      await this.publishTransports([[info, true]]);
      return result;
    } catch (err) {
      if (isNoAnswerError(err)) {
        await this.publishTransports([[info, false]]);
        this.scheduleRescan(info);
      } else if (err instanceof BroadlinkDeviceError || err instanceof BroadlinkProtocolError) {
        if (err instanceof BroadlinkProtocolError) {
          logger.warn(`${deviceName(info)} (${info.ip}) sent an unreadable answer: ${err.message}`);
        }
        await this.publishTransports([[info, true]]);
      }
      throw err;
    }
  }

  /**
   * Scan the network again, in the background, after a device stopped
   * answering. The registry follows a device by its MAC, so the scan updates
   * its address and the next command reaches it.
   * @returns {Promise<void>|null} the scan started, or null when throttled
   */
  scheduleRescan(info) {
    const now = this.now();
    if (this.lastRescanAt !== null && now - this.lastRescanAt < RESCAN_MIN_INTERVAL_MS) {
      return null;
    }
    this.lastRescanAt = now;
    logger.info(`${deviceName(info)} did not answer: scanning the network again`);
    this.rescan = new Promise((resolve) => {
      setTimeout(resolve, this.rescanDelayMs).unref?.();
    })
      .then(() => this.scan())
      .then(() => undefined)
      .catch((err) => logger.warn(`Rescan after an unreachable device failed: ${err.message}`));
    return this.rescan;
  }

  /** Publish every known device (idempotent: upsert by external_id). */
  async publish() {
    await this.gladys.publishDiscoveredDevices(
      buildDiscoveredDevices(this.gladys, this.registry, this.context),
    );
  }

  resolve(gladysDevice) {
    const info = this.registry.findByGladysDevice(this.gladys, gladysDevice);
    if (!info) {
      throw new Error(`Unknown Broadlink device ${gladysDevice.external_id}`);
    }
    return { info, client: this.registry.getClient(info), blueprint: getBlueprint(info) };
  }

  async onSetValue(device, feature, value) {
    const { info, client, blueprint } = this.resolve(device);
    if (typeof blueprint.onSetValue !== 'function') {
      throw new Error(`${deviceName(info)} has nothing to control`);
    }
    await this.track(info, () =>
      blueprint.onSetValue(this.gladys, { feature, value, client, info, codes: this.codes }),
    );
  }

  async onPoll(device) {
    const { info, client, blueprint } = this.resolve(device);
    if (typeof blueprint.onPoll !== 'function') return;
    // Gladys ticks at most every minute: skip the ticks that come before the
    // configured interval. Half a tick of tolerance, since the core's clock
    // routinely lands a few milliseconds short.
    const intervalMs = this.config.poll_frequency * 1000;
    const tolerance = gladysPollFrequency(this.config.poll_frequency) / 2;
    const last = this.lastPollAt.get(info.mac);
    if (last !== undefined && this.now() - last < intervalMs - tolerance) return;
    await this.track(info, () => blueprint.onPoll(this.gladys, { client, info }));
    // Recorded after a successful read only: a failed one is retried on the
    // next tick instead of a whole interval later.
    this.lastPollAt.set(info.mac, this.now());
  }

  /** Remote chosen in an action or scene field (a device external_id). */
  resolveRemote(externalId) {
    const resolved = this.resolve({ external_id: externalId });
    if (resolved.info.kind !== 'remote') {
      throw new Error(`${deviceName(resolved.info)} is not a universal remote (RM)`);
    }
    return resolved;
  }

  // --- Manifest actions ------------------------------------------------------

  async learnCode({ device, name, signal = 'ir' }) {
    const { info, client } = this.resolveRemote(device);
    if (this.codes.findByName(info.mac, name)) {
      throw new Error(`A code named "${name}" already exists on this remote`);
    }
    let code;
    if (signal === 'rf') {
      if (!RF_PROTOCOLS.has(info.protocol)) {
        throw new Error(`${info.model} cannot learn radio (RF) codes, only infrared ones`);
      }
      ({ code } = await learnRfCode(client, info.protocol, this.learning));
    } else {
      code = await learnIrCode(client, info.protocol, this.learning);
    }
    const entry = await this.codes.add(info.mac, name, code);
    await this.publish();
    this.refreshWidgets();
    return {
      en: `Code "${entry.name}" learned (${code.length} bytes). ${DISCOVERY_HINT.en}`,
      fr: `Code « ${entry.name} » appris (${code.length} octets). ${DISCOVERY_HINT.fr}`,
      de: `Code „${entry.name}“ angelernt (${code.length} Bytes). ${DISCOVERY_HINT.de}`,
      es: `Código «${entry.name}» aprendido (${code.length} bytes). ${DISCOVERY_HINT.es}`,
    };
  }

  async importCode({ device, name, code }) {
    const { info } = this.resolveRemote(device);
    const entry = await this.codes.add(info.mac, name, parseCode(code));
    await this.publish();
    this.refreshWidgets();
    return {
      en: `Code "${entry.name}" imported. ${DISCOVERY_HINT.en}`,
      fr: `Code « ${entry.name} » importé. ${DISCOVERY_HINT.fr}`,
      de: `Code „${entry.name}“ importiert. ${DISCOVERY_HINT.de}`,
      es: `Código «${entry.name}» importado. ${DISCOVERY_HINT.es}`,
    };
  }

  async sendCode({ device, name, repeat = 1 }) {
    const { info, client } = this.resolveRemote(device);
    const entry = this.codes.get(info.mac, name);
    if (!entry) {
      throw new Error(`No code named "${name}" on ${deviceName(info)}`);
    }
    const times = Math.min(10, Math.max(1, Math.trunc(Number(repeat) || 1)));
    // Through track(), like any command: an RM that does not answer flips its
    // transport badge to "unreachable".
    await this.track(info, async () => {
      for (let i = 0; i < times; i += 1) {
        await sendCode(client, info.protocol, entry.code);
      }
    });
    return {
      en: `Code "${entry.name}" sent.`,
      fr: `Code « ${entry.name} » envoyé.`,
      de: `Code „${entry.name}“ gesendet.`,
      es: `Código «${entry.name}» enviado.`,
    };
  }

  async deleteCode({ device, name }) {
    const { info } = this.resolveRemote(device);
    if (!(await this.codes.remove(info.mac, name))) {
      throw new Error(`No code named "${name}" on ${deviceName(info)}`);
    }
    await this.publish();
    this.refreshWidgets();
    return {
      en: `Code "${name}" deleted. ${DISCOVERY_HINT.en}`,
      fr: `Code « ${name} » supprimé. ${DISCOVERY_HINT.fr}`,
      de: `Code „${name}“ gelöscht. ${DISCOVERY_HINT.de}`,
      es: `Código «${name}» eliminado. ${DISCOVERY_HINT.es}`,
    };
  }

  listCodes({ device }) {
    const { info } = this.resolveRemote(device);
    const names = this.codes.list(info.mac).map((entry) => entry.name);
    if (names.length === 0) {
      return {
        en: `No code saved on ${deviceName(info)} yet.`,
        fr: `Aucun code enregistré sur ${deviceName(info)} pour l'instant.`,
        de: `Noch kein Code auf ${deviceName(info)} gespeichert.`,
        es: `Todavía no hay ningún código guardado en ${deviceName(info)}.`,
      };
    }
    return {
      en: `${names.length} code(s) on ${deviceName(info)}: ${names.join(', ')}`,
      fr: `${names.length} code(s) sur ${deviceName(info)} : ${names.join(', ')}`,
      de: `${names.length} Code(s) auf ${deviceName(info)}: ${names.join(', ')}`,
      es: `${names.length} código(s) en ${deviceName(info)}: ${names.join(', ')}`,
    };
  }

  // --- Dashboard widget ------------------------------------------------------

  /**
   * Content of the "Broadlink remote" widget, built from memory: opening a
   * dashboard never talks to the RM.
   * @param {{ settings?: { remote?: string, codes?: string } }} [request]
   */
  remoteWidget({ settings = {} } = {}) {
    const info = settings.remote
      ? this.registry.findByGladysDevice(this.gladys, { external_id: settings.remote })
      : null;
    const codes = info?.kind === 'remote' ? this.codes.list(info.mac) : [];
    return buildRemoteWidget(this.gladys, info ?? null, codes, settings);
  }

  /**
   * A tap on the widget: a code button (the code in `params`) or the "More
   * codes" form (the code and the repeat count in `values`, validated by the
   * core). Resolves the toast shown to the user.
   */
  async remoteWidgetAction(actionKey, params = {}, { settings = {}, values } = {}) {
    const known =
      actionKey === WIDGET_ACTIONS.MORE || actionKey.startsWith(WIDGET_ACTIONS.CODE_PREFIX);
    if (!known) throw new Error(`Unknown widget action "${actionKey}"`);
    const name = values?.code ?? params.code;
    if (!name) throw new Error('No code chosen');
    const repeat = values?.repeat ?? 1;
    const message = await this.sendCode({ device: settings.remote, name, repeat });
    // Only once the code is out: a scene bound to "TV on pressed" (dim the
    // lights...) follows what the remote really did. Never from a scene action
    // (sendCode alone), so a scene can never loop through this trigger.
    const { info } = this.resolveRemote(settings.remote);
    await this.fireSceneEvent(SCENE_TRIGGERS.WIDGET_BUTTON_PRESSED, {
      remote: this.gladys.externalIds(info.kind, info.mac).device,
      code: this.codes.get(info.mac, name)?.name ?? name,
      remote_name: deviceName(info),
      repeat: Math.min(10, Math.max(1, Math.trunc(Number(repeat) || 1))),
    });
    return message;
  }

  /**
   * Fire a manifest scene trigger. Never throws: the code was sent, so a core
   * without scene triggers (or a 429) must not turn the toast into an error.
   */
  async fireSceneEvent(key, data) {
    if (typeof this.gladys.publishSceneEvent !== 'function') return;
    try {
      await this.gladys.publishSceneEvent(key, data);
    } catch (err) {
      logger.warn(`publishSceneEvent(${key}) failed: ${err.message}`);
    }
  }

  /** Ask the core to re-pull the widget (the list of codes changed). Never throws. */
  refreshWidgets() {
    if (typeof this.gladys.requestWidgetRefresh !== 'function') return;
    Promise.resolve()
      .then(() => this.gladys.requestWidgetRefresh(WIDGETS.REMOTE))
      .catch((err) => logger.warn(`requestWidgetRefresh failed: ${err.message}`));
  }

  /** Summary of the known devices, for the "list devices" action. */
  listDevices() {
    const devices = this.registry.all();
    if (devices.length === 0) {
      return {
        en: 'No Broadlink device found yet. Run a scan from the Discover tab.',
        fr: "Aucun appareil Broadlink trouvé pour l'instant. Lancez un scan depuis l'onglet Découverte.",
        de: 'Noch kein Broadlink-Gerät gefunden. Starte einen Scan im Tab „Entdecken“.',
        es: 'Todavía no se ha encontrado ningún dispositivo Broadlink. Inicie una búsqueda desde la pestaña «Descubrir».',
      };
    }
    const lines = devices.map(
      (info) =>
        `${deviceName(info)} — ${info.model} — ${info.ip} — ${formatMac(info.mac)}${info.locked ? ' (locked)' : ''}`,
    );
    const text = lines.join('\n');
    return { en: text, fr: text, de: text, es: text };
  }
}
