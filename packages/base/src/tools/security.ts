import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import {
  booleanOrNull,
  errorText,
  numberOrNull,
  recordOrNull,
  strictTextList,
} from '@/tools/common';

/**
 * The security posture settings of a system: FIPS and STIG mode, the password
 * policy, and two-factor authentication.
 *
 * No verdict: "secure" is a claim against a standard defined outside this
 * repository. The two reads are separate sections, each with its own
 * `unavailable`, because either can fail on its own.
 */

const NOT_A_SECURITY_CONFIG = 'the system did not answer with a security configuration';

const NOT_A_TWO_FACTOR_CONFIG = 'the system did not answer with a two-factor configuration';

interface SecuritySettings {
  fips_enabled: boolean | null;
  stig_enabled: boolean | null;
  min_password_age: number | null;
  max_password_age: number | null;
  min_password_length: number | null;
  password_history_length: number | null;
  password_complexity_ruleset: string[] | null;
}

interface TwoFactorService {
  service: string;
  enabled: boolean | null;
}

interface TwoFactorSettings {
  enabled: boolean | null;
  services: TwoFactorService[] | null;
  window: number | null;
}

interface Attempt<T> {
  value: T | null;
  error: string | null;
}

/**
 * Read from the payload's own keys rather than the one declared field (`ssh`),
 * so a service a later release adds is still reported. A non-boolean value is
 * kept with `enabled` null, since dropping it would say the service is not
 * covered; an empty key nulls the whole list for the same reason. Sorted,
 * since key order means nothing.
 */
function twoFactorServices(value: unknown): TwoFactorService[] | null {
  const services = recordOrNull(value);
  if (services === null) return null;
  const names = Object.keys(services);
  if (names.some((name) => name.length === 0)) return null;
  return names.sort().map((service) => ({ service, enabled: booleanOrNull(services[service]) }));
}

/**
 * A wrong `false` on FIPS or STIG is the expensive direction, so the declared
 * booleans are still read through a guard. An absent and a null policy field
 * both become null; the distinction that matters is null against zero.
 */
async function readSecurity(system: SystemHandle): Promise<Attempt<SecuritySettings>> {
  try {
    const answer = await firstValueFrom(system.client.api.call('system.security.config'));
    const settings = recordOrNull(answer);
    if (settings === null) return { value: null, error: NOT_A_SECURITY_CONFIG };
    return {
      value: {
        // The configured setting, not the running state, which is the separate
        // `system.security.info.fips_enabled` that no tool here reads.
        fips_enabled: booleanOrNull(settings['enable_fips']),
        stig_enabled: booleanOrNull(settings['enable_gpos_stig']),
        // The surface states no unit, so none is put in the names.
        min_password_age: numberOrNull(settings['min_password_age']),
        max_password_age: numberOrNull(settings['max_password_age']),
        min_password_length: numberOrNull(settings['min_password_length']),
        password_history_length: numberOrNull(settings['password_history_length']),
        // Strict: a ruleset one class shorter would say the policy requires less.
        password_complexity_ruleset: strictTextList(settings['password_complexity_ruleset']),
      },
      error: null,
    };
  } catch (reason) {
    return { value: null, error: errorText(reason) };
  }
}

/**
 * `window` is (unconfirmed) a one-time password's validity window, read off its
 * name; the surface states no unit.
 */
async function readTwoFactor(system: SystemHandle): Promise<Attempt<TwoFactorSettings>> {
  try {
    const answer = await firstValueFrom(system.client.api.call('auth.twofactor.config'));
    const settings = recordOrNull(answer);
    if (settings === null) return { value: null, error: NOT_A_TWO_FACTOR_CONFIG };
    return {
      value: {
        enabled: booleanOrNull(settings['enabled']),
        services: twoFactorServices(settings['services']),
        window: numberOrNull(settings['window']),
      },
      error: null,
    };
  } catch (reason) {
    return { value: null, error: errorText(reason) };
  }
}

/** Spelled out because `undefined` would serialize to no key at all. */
const UNREAD_SECURITY: SecuritySettings = {
  fips_enabled: null,
  stig_enabled: null,
  min_password_age: null,
  max_password_age: null,
  min_password_length: null,
  password_history_length: null,
  password_complexity_ruleset: null,
};

const UNREAD_TWO_FACTOR: TwoFactorSettings = {
  enabled: null,
  services: null,
  window: null,
};

export const securityConfig: ReadOnlyTool = {
  name: 'security_config',
  description:
    'The security posture SETTINGS of a TrueNAS system: FIPS mode, STIG mode, ' +
    'the password policy, and whether two-factor authentication is switched ' +
    'on. THIS TOOL STATES NO VERDICT and has no compliant, secure or pass/fail ' +
    'field of any kind. "Secure" and "compliant" are claims against a standard ' +
    'that lives outside this system — a framework, a policy, a contract — and ' +
    'nothing has told this tool which one, so it reports the settings and names ' +
    'what it could not read. Any pass/fail reading of them is yours, and must ' +
    'be stated as being against a named standard. `fleet_compliance_report` ' +
    'does not read any of these settings; it reports auditing, certificates, ' +
    'directory services, shares and updates, so a clean answer from it says ' +
    'NOTHING about anything below. ' +
    'The result has TWO SECTIONS, `security` and `two_factor`, which come from ' +
    'SEPARATE READS ON UNRELATED PARTS OF THE MIDDLEWARE AND CAN FAIL ' +
    'INDEPENDENTLY. Each carries `unavailable`: null where that section was ' +
    'read, and otherwise what the system said about the failure — and then ' +
    'EVERY OTHER FIELD IN THAT SECTION IS NULL BECAUSE IT WAS NOT READ, not ' +
    'because the system reported nothing. A failure in one section never ' +
    'empties or falsifies the other. ' +
    'In `security`: BOTH MODE FIELDS ARE THE CONFIGURED SETTING AND NEITHER IS ' +
    'THE RUNNING STATE. `fips_enabled` is whether the system is CONFIGURED to ' +
    'run in FIPS 140 validated-cryptography mode, read from the setting the ' +
    'middleware spells `enable_fips`. Whether it is ACTUALLY running that way is ' +
    'a separate call, `system.security.info.fips_enabled`, which NO TOOL IN THIS ' +
    'CATALOG makes — that the middleware answers the two separately is the ' +
    'reason to keep them distinct, so a true here is that the mode is set and is ' +
    'NOT proof the running system is in it. `stig_enabled` is the same kind of ' +
    'answer for STIG mode — the General Purpose Operating System Security ' +
    'Technical Implementation Guide hardening profile, which the middleware ' +
    'spells `enable_gpos_stig`; it is a hardening mode and NOT a statement that ' +
    'the system passes a STIG assessment, and the surface this tool is pinned to ' +
    'offers no running-state call for it at all. Each is true, false, or NULL WHERE THE ' +
    'SYSTEM REPORTED NO VALUE THIS TOOL COULD READ — and a null is neither ' +
    'answer, so a null must never be read as the mode being off. ' +
    'THE PASSWORD POLICY FIELDS ARE THE ONES MOST EASILY MISREAD. ' +
    '`min_password_length` is the shortest password the system accepts, ' +
    '`password_history_length` is how many previous passwords it refuses to let ' +
    'a user reuse, and `min_password_age` and `max_password_age` are how long a ' +
    'password must be kept before it may be changed and how long it may be kept ' +
    'before it must be. EACH IS NULL WHERE THE SYSTEM REPORTED NO VALUE THIS ' +
    'TOOL COULD READ, which covers a system that reported the field as unset, a ' +
    'TrueNAS version that does not report the field at all, and a value that ' +
    'arrived as something other than a finite number — those are one answer here, ' +
    'and that answer is "this was not established". A NULL IS NEVER A ZERO AND ' +
    'IS NEVER "NO POLICY". A null `min_password_length` does NOT mean passwords ' +
    'of any length are accepted, a null `password_history_length` does NOT mean ' +
    'reuse is allowed, and a null `max_password_age` does NOT mean passwords ' +
    'never expire. Reporting any of those as a finding on a null is reporting a ' +
    'finding that has not been established; say the setting was not reported ' +
    'instead. A ZERO, where one is reported, IS a value the system stated and ' +
    'is to be read as itself. NO UNIT IS REPORTED FOR ANY OF THESE NUMBERS: ' +
    'the API this tool reads declares `min_password_age` and `max_password_age` ' +
    'as bare numbers and states no unit for them, so this tool states none ' +
    'either — do not assume days, and do not convert them. ' +
    '`password_complexity_ruleset` is the character classes a password must ' +
    'draw from, as the system names them; `UPPER`, `LOWER`, `NUMBER` and ' +
    '`SPECIAL` are the declared values and THE SET IS NOT CLOSED, so any other ' +
    'value is passed through as the system spelled it. An EMPTY list is a real ' +
    'answer — the system reported the ruleset and it names no classes — while ' +
    'NULL means no ruleset this tool could read was reported, and null is never ' +
    'to be read as the empty one. The list is nulled WHOLE rather than shortened ' +
    'if any entry cannot be read, so a ruleset that is reported is complete. ' +
    'In `two_factor`: `enabled` is whether two-factor authentication is ' +
    'switched on at all — true, false, or null where the system reported no ' +
    'value this tool could read, and a null is not a false. `services` is one ' +
    'entry per service the two-factor configuration named, sorted by name, with ' +
    '`service` as the system spelled it and `enabled` true, false, or null ' +
    'where the system said nothing this tool could read about that service. ' +
    'THE ONLY SERVICE THIS PAYLOAD CAN REPORT IS SSH: the API surface this tool ' +
    'is pinned to declares exactly one service field, `ssh`, so a name a later ' +
    'TrueNAS release adds is passed through if it arrives but nothing here can ' +
    'be relied on to name it. THAT MAKES ABSENCE UNINFORMATIVE — this tool ' +
    'CANNOT tell you whether two-factor applies to the web UI, the API, or ' +
    'anything else that is not SSH, and a service not appearing here is not ' +
    'evidence that two-factor does not cover it. `services` is null where the ' +
    'system reported no service configuration this tool could read; an EMPTY ' +
    'list, or a list whose entries are all false, is the different and stronger ' +
    'answer that two-factor covers NOTHING THIS PAYLOAD NAMES. `enabled` true ' +
    'with such a list is two-factor switched on and applied to nothing it can ' +
    'name, which is a real state and is worth reporting as itself rather than ' +
    'as "two-factor is on". `window` is (unconfirmed) the validity window of a ' +
    'one-time password, passed through as the number the system gave; THE API ' +
    'DECLARES NO UNIT FOR IT and neither does this tool, so do not render it as ' +
    'seconds, minutes or steps. It is null where the system reported no number ' +
    'this tool could read. ' +
    'EVERYTHING HERE IS SYSTEM-WIDE SETTINGS AND NOTHING HERE IS PER-ACCOUNT. ' +
    'Whether an individual account has two-factor set up is reported by NO ' +
    'TOOL IN THIS CATALOG — `users_list` returns no two-factor state, so do ' +
    'not send a caller there for it. What an account is permitted to do is not ' +
    'reported here either, and `users_list` says outright that it does not ' +
    'report it; who may reach a SHARE, and with what rights, is `share_access`, ' +
    'asked one share at a time rather than one account at a time, and which ' +
    'groups hold which ADMINISTRATIVE ROLES is `privileges_list`, which is ' +
    'keyed on a GROUP AND NEVER ON AN ACCOUNT — so it is read together with ' +
    '`users_list`, which reports which account is in which group, and neither ' +
    'of the two alone says what one named account may administer. ' +
    'Whether the hardware is CAPABLE of FIPS, ' +
    'as opposed to whether it is on, is not reported. This tool only reports. ' +
    'It does not enable or disable FIPS or STIG mode, change any password ' +
    'policy setting, or turn two-factor authentication on or off — those are ' +
    '`system.security.update` and `auth.twofactor.update`, and neither is in ' +
    'this catalog.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // Neither read can fail the tool.
    const [security, twoFactor] = await Promise.all([
      readSecurity(system),
      readTwoFactor(system),
    ]);
    return {
      security: { unavailable: security.error, ...(security.value ?? UNREAD_SECURITY) },
      two_factor: { unavailable: twoFactor.error, ...(twoFactor.value ?? UNREAD_TWO_FACTOR) },
    };
  },
};
