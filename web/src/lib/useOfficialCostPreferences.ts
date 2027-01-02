import { useState } from 'react'
import { readLocal, writeLocal } from './local-storage'
import { USD_TO_CNY, validExchangeRate, type OfficialCostCurrency } from './official-pricing'

const CURRENCY_KEY = 'wb_official_price_currency'
const RATE_KEY = 'wb_official_price_exchange_rate'

/** 由用量页持有，切换视图不重置。汇率输入过程中的无效文本只留在编辑框里。 */
export function useOfficialCostPreferences() {
  const [currency, setCurrency] = useState<OfficialCostCurrency>(() => readLocal(CURRENCY_KEY) === 'usd' ? 'usd' : 'cny')
  const [exchangeRate, setExchangeRate] = useState(() => {
    const rate = Number(readLocal(RATE_KEY))
    return validExchangeRate(rate) ? rate : USD_TO_CNY
  })

  return {
    currency,
    exchangeRate,
    changeCurrency(next: OfficialCostCurrency) {
      setCurrency(next)
      writeLocal(CURRENCY_KEY, next)
    },
    changeRate(rate: number) {
      if (!validExchangeRate(rate)) return
      setExchangeRate(rate)
      writeLocal(RATE_KEY, String(rate))
    },
  }
}

export type CostPreferences = ReturnType<typeof useOfficialCostPreferences>
