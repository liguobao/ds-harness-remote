import { describe, it, expect } from '@ohos/hypium';
import { preferences } from '@kit.ArkData';
import { asset } from '@kit.AssetStoreKit';
import { util } from '@kit.ArkTS';
import { abilityDelegatorRegistry } from '@kit.TestKit';
import {
  AssetStoreDriver,
  SecureStorageUnavailableError,
  SecureStore,
  StoredServerConfig,
} from '../../../main/ets/services/SecureStore';
import { DeviceIdentity, TokenPair } from '../../../main/ets/model/Types';

const TEST_NAMESPACE: string = 'dshremote.ohostest';
const TEST_STORE_NAME: string = TEST_NAMESPACE + '.store';
const KEY_IDENTITY: string = 'dshremote.identity.v1';
const KEY_CREDENTIALS: string = 'dshremote.credentials.v1';
const KEY_HOST_PINS: string = 'dshremote.hostPins.v1';
const LEGACY_PROFILES: string = 'dshremote.hostPins.v1.profiles';
const ABSENT_PREF: string = '__dsh_absent_pref__';

class FailingAddAssetDriver implements AssetStoreDriver {
  async add(_attrs: asset.AssetMap): Promise<void> {
    throw new Error('simulated asset store lock (24000003)');
  }

  async query(query: asset.AssetMap): Promise<Array<asset.AssetMap>> {
    return await asset.query(query);
  }

  async remove(query: asset.AssetMap): Promise<void> {
    await asset.remove(query);
  }
}

function encodeUtf8(text: string): Uint8Array {
  const encoder: util.TextEncoder = new util.TextEncoder();
  return encoder.encodeInto(text);
}

function decodeUtf8(bytes: Uint8Array): string {
  const decoder: util.TextDecoder = util.TextDecoder.create('utf-8');
  return decoder.decodeToString(bytes);
}

function assertPrefAbsent(prefs: preferences.Preferences, key: string): void {
  const value: preferences.ValueType = prefs.getSync(key, ABSENT_PREF);
  expect(value === ABSENT_PREF).assertTrue();
}

function readRequiredPrefString(prefs: preferences.Preferences, key: string): string {
  const value: preferences.ValueType = prefs.getSync(key, ABSENT_PREF);
  expect(typeof value === 'string' && value !== ABSENT_PREF).assertTrue();
  return value as string;
}

async function queryAssetSecret(alias: string): Promise<string | undefined> {
  try {
    const query: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    query.set(asset.Tag.ALIAS, encodeUtf8(alias));
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    const rows: Array<asset.AssetMap> = await asset.query(query);
    if (rows.length === 0) {
      return undefined;
    }
    const secret: asset.Value | undefined = rows[0].get(asset.Tag.SECRET);
    if (secret instanceof Uint8Array) {
      return decodeUtf8(secret);
    }
    throw new Error('asset.query returned record without Uint8Array SECRET for ' + alias);
  } catch (error) {
    const code: Object | undefined = (error as Record<string, Object>)['code'];
    if (code === 24000002) {
      return undefined;
    }
    throw new Error('asset.query failed unexpectedly for ' + alias + ' (code=' + String(code) + ')');
  }
}

async function openTestPrefs(): Promise<preferences.Preferences> {
  const context = abilityDelegatorRegistry.getAbilityDelegator().getAppContext();
  const options: preferences.Options = { name: TEST_STORE_NAME };
  return await preferences.getPreferences(context, options);
}

async function newIsolatedStore(assetDriver?: AssetStoreDriver): Promise<SecureStore> {
  const context = abilityDelegatorRegistry.getAbilityDelegator().getAppContext();
  const store: SecureStore = assetDriver !== undefined
    ? new SecureStore(TEST_NAMESPACE, assetDriver)
    : new SecureStore(TEST_NAMESPACE);
  await store.init(context);
  return store;
}

export default function secureStoreTest() {
  describe('HarmonySecureStore', () => {
    it('secrets_are_written_to_the_asset_store_without_plaintext_kv', 0, async () => {
      const store: SecureStore = await newIsolatedStore();
      const config = new StoredServerConfig();
      config.baseUrl = 'https://example.test';
      config.email = 'health@example.test';
      const pair: TokenPair = new TokenPair();
      pair.accessToken = 'asset-health-access';
      pair.accessTokenExpiresAt = 1700000000;
      pair.refreshToken = 'asset-health-refresh';
      pair.refreshTokenExpiresAt = 1800000000;
      try {
        await store.saveConfig(config);
        await store.saveCredentials(pair, config);
        // Fails when the device cannot use Asset Store Kit, which is exactly the condition a
        // plaintext-KV implementation would have hidden.
        expect(store.isSecretStorageHealthy()).assertTrue();
        const rawAsset: string | undefined = await queryAssetSecret(TEST_NAMESPACE + '.credentials.v1');
        expect(rawAsset !== undefined && rawAsset.includes('asset-health-refresh')).assertTrue();
        const prefs: preferences.Preferences = await openTestPrefs();
        assertPrefAbsent(prefs, KEY_CREDENTIALS);
        assertPrefAbsent(prefs, LEGACY_PROFILES);
      } finally {
        await store.clearCredentials();
      }
    })

    it('round_trips_account_tokens_via_asset_store_only', 0, async () => {
      const store: SecureStore = await newIsolatedStore();
      const pair: TokenPair = new TokenPair();
      pair.accessToken = 'access-token-for-test';
      pair.accessTokenExpiresAt = 1700000000;
      pair.refreshToken = 'refresh-token-for-test';
      pair.refreshTokenExpiresAt = 1800000000;
      const config = new StoredServerConfig();
      config.baseUrl = 'https://example.test';
      config.email = 'test@example.test';
      try {
        await store.saveConfig(config);
        await store.saveCredentials(pair, config);

        const rawAsset: string | undefined = await queryAssetSecret(TEST_NAMESPACE + '.credentials.v1');
        expect(rawAsset !== undefined && rawAsset.includes(pair.refreshToken)).assertTrue();
        const prefs: preferences.Preferences = await openTestPrefs();
        assertPrefAbsent(prefs, KEY_CREDENTIALS);

        const loaded: TokenPair | undefined = await store.loadCredentials(config);
        expect(loaded !== undefined).assertTrue();
        expect(loaded!.accessToken).assertEqual(pair.accessToken);
        expect(loaded!.refreshToken).assertEqual(pair.refreshToken);
      } finally {
        await store.clearCredentials();
      }
      expect((await store.loadCredentials(config)) === undefined).assertTrue();
      expect((await queryAssetSecret(TEST_NAMESPACE + '.credentials.v1')) === undefined).assertTrue();
    })

    it('refuses_plaintext_fallback_when_asset_store_fails', 0, async () => {
      const cleanupStore: SecureStore = await newIsolatedStore();
      await cleanupStore.clearCredentials();
      await cleanupStore.resetIdentity();

      const degradedStore: SecureStore = await newIsolatedStore(new FailingAddAssetDriver());
      const config = new StoredServerConfig();
      config.baseUrl = 'https://example.test';
      config.email = 'degraded@example.test';
      await degradedStore.saveConfig(config);

      const pair: TokenPair = new TokenPair();
      pair.accessToken = 'degraded-access';
      pair.accessTokenExpiresAt = 1700000000;
      pair.refreshToken = 'degraded-refresh';
      pair.refreshTokenExpiresAt = 1800000000;

      let credRejected: boolean = false;
      try {
        await degradedStore.saveCredentials(pair, config);
      } catch (error) {
        credRejected = error instanceof SecureStorageUnavailableError;
      }
      expect(credRejected).assertTrue();
      expect(degradedStore.isSecretStorageHealthy()).assertFalse();
      expect((await queryAssetSecret(TEST_NAMESPACE + '.credentials.v1')) === undefined).assertTrue();

      const identity: DeviceIdentity = new DeviceIdentity();
      identity.deviceId = '0198abc0-1234-7abc-8123-123456789abd';
      identity.name = 'HarmonyOS · degraded test';
      identity.platform = 'harmonyos';
      identity.publicKey = 'C'.repeat(43);
      identity.privateKey = 'D'.repeat(43);

      let idRejected: boolean = false;
      try {
        await degradedStore.saveIdentity(identity);
      } catch (error) {
        idRejected = error instanceof SecureStorageUnavailableError;
      }
      expect(idRejected).assertTrue();
      expect((await queryAssetSecret(TEST_NAMESPACE + '.identity.' + identity.deviceId)) === undefined).assertTrue();

      const prefs: preferences.Preferences = await openTestPrefs();
      assertPrefAbsent(prefs, KEY_CREDENTIALS);
      assertPrefAbsent(prefs, KEY_IDENTITY);
    })

    it('round_trips_device_identity_without_storing_the_private_key_in_kv', 0, async () => {
      const store: SecureStore = await newIsolatedStore();
      const identity: DeviceIdentity = new DeviceIdentity();
      identity.deviceId = '0198abc0-1234-7abc-8123-123456789abc';
      identity.name = 'HarmonyOS · test';
      identity.platform = 'harmonyos';
      identity.publicKey = 'A'.repeat(43);
      identity.privateKey = 'B'.repeat(43);
      try {
        await store.saveIdentity(identity);

        const loaded: DeviceIdentity | undefined = await store.loadIdentity();
        expect(loaded !== undefined).assertTrue();
        expect(loaded!.deviceId).assertEqual(identity.deviceId);
        expect(loaded!.privateKey).assertEqual(identity.privateKey);

        const assetSecret: string | undefined = await queryAssetSecret(TEST_NAMESPACE + '.identity.' + identity.deviceId);
        expect(assetSecret).assertEqual(identity.privateKey);

        const prefs: preferences.Preferences = await openTestPrefs();
        const kvRecord: string = readRequiredPrefString(prefs, KEY_IDENTITY);
        expect(kvRecord.includes(identity.publicKey)).assertTrue();
        expect(kvRecord.includes(identity.privateKey)).assertFalse();
        expect(kvRecord.includes('privateKey')).assertFalse();
      } finally {
        await store.resetIdentity();
      }
      expect((await queryAssetSecret(TEST_NAMESPACE + '.identity.' + identity.deviceId)) === undefined).assertTrue();
    })

    it('supports_forgetting_a_pinned_host_key_without_plaintext_kv_leak', 0, async () => {
      const store: SecureStore = await newIsolatedStore();
      const pins: Record<string, string> = { 'host-a': 'key-a', 'host-b': 'key-b' };
      try {
        await store.saveHostPins(pins);
        expect(Object.keys(store.loadHostPins()).length).assertEqual(2);
        const rawPinsAsset: string | undefined = await queryAssetSecret(TEST_NAMESPACE + '.hostPins.v1');
        expect(rawPinsAsset !== undefined && rawPinsAsset.includes('key-a')).assertTrue();
        const prefs: preferences.Preferences = await openTestPrefs();
        assertPrefAbsent(prefs, KEY_HOST_PINS);

        await store.forgetHostPin('host-a');
        const left: Record<string, string> = store.loadHostPins();
        expect(Object.keys(left).length).assertEqual(1);
        expect(left['host-b']).assertEqual('key-b');
      } finally {
        await store.clearHostPins();
      }
      expect((await queryAssetSecret(TEST_NAMESPACE + '.hostPins.v1')) === undefined).assertTrue();
    })
  })
}
