export const ACCOUNT_CHANNEL = 'qianchuan:shopAccounts'

export type AccountResult =
  | { ok: true; accounts: { id: string; name?: string }[]; page: number; pages: number }
  | { ok: false; message: string }

declare global {
  interface Window {
    queryQianchuanAccounts?: (page: number) => Promise<AccountResult>
  }
}
