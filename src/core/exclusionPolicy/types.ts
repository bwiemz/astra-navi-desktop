import type { EncryptedStore } from "../encryptedStore.ts";
import type { PrivateFolderOptions } from "./privateFolders.ts";

export interface ExclusionRule {
  id: string;
  apps: string[];
  urls: string[];
  paths: string[];
  titles?: string[];
  reason?: string;
  locked: boolean;
  createdAt: string;
}

export interface ExclusionRuleInput {
  id?: string;
  apps?: readonly string[];
  urls?: readonly string[];
  paths?: readonly string[];
  titles?: readonly string[];
  reason?: string;
}

export interface ExclusionTarget {
  app?: string;
  /** A link, or an address named in a text: banks are those of `isBankingUrl`. */
  url?: string;
  /**
   * Where a browser is, told by its address field, its tab or its toolbar: banks are those of
   * `isBankPage`. Never for an address that is only written somewhere.
   */
  browserAt?: string;
  path?: string;
  title?: string;
  /**
   * The browser's address is known and is no bank's, so words such as "bank account" in the title
   * of its page say nothing. They count wherever this is not given.
   */
  notABank?: boolean;
}

export interface ExclusionPolicyOptions {
  apps?: readonly string[];
  urls?: readonly string[];
  paths?: readonly string[];
  rules?: readonly ExclusionRuleInput[];
  home?: string;
  workspace?: string;
  dataDir?: string;
  /**
   * Seals the user's own rules as `exclusions.enc` (the daemon always gives one). Without it
   * (her test rigs) they stay a plain `exclusions.json`.
   */
  encryptedStore?: EncryptedStore | null;
  caseInsensitivePaths?: boolean;
  /** Limits on looking up on disk what a rule with a wildcard names. */
  folderSearch?: PrivateFolderOptions;
}

export interface DomainCandidateMatch {
  candidate: string;
  line: string;
  candStart: number;
  candEnd: number;
}

export interface MemoryRefTarget {
  ref: string;
  isUrlField: boolean;
  skipPathGlobs?: boolean;
}

export interface PrivacySignalBuckets {
  paths: Set<string>;
  urls: Set<string>;
  apps: Set<string>;
  titles: Set<string>;
  dataKinds: Set<string>;
}
