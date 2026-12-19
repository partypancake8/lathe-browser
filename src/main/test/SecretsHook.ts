// Test hook additions (SWYR_TEST=1 only) for the secrets store: encryption switched off as on a Mac whose Keychain
// cannot be used, and a fresh read of a secrets file as the next launch would make it.
// Only whether a value is set (or equals one the test passed in) comes back, never the value.
import { Secrets, setTestEncryptionOff, type SecretName } from '../secrets/Secrets'

export function installSecretsHook(): void {
  const hook = globalThis.__swyr as unknown as Record<string, unknown> | undefined
  if (!hook) return
  hook.secretsEncryptionOff = (off: boolean): void => setTestEncryptionOff(off === true)
  hook.secretsReadFresh = (dir: string, name: SecretName, expected: string): { has: boolean; same: boolean } => {
    const v = new Secrets(dir).get(name)
    return { has: Boolean(v), same: v === expected }
  }
}
