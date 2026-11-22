// Shapes the API returns, shared by several screens.

export interface Item {
  id: string; name: string; unit: 'pcs' | 'kg' | 'l'; price_paise: number; stock_milli: number; allow_loose_pcs: boolean;
  aliases: Array<{ id: string; alias: string }>; units: Array<{ name: string; factor_milli: number }>; cost_paise?: number;
  low_level_milli: number; needs_count: boolean; needs_details: boolean; version: number;
}
export interface Customer { id: string; name: string; nickname: string | null; balance_paise: number; credit_limit_paise: number | null; phone_masked: string | null }
