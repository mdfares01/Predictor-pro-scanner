package com.proscanner.app.data.model

/** Win/loss counts computed only from outcomes the user entered themselves. */
data class OutcomeGroup(val label: String, val wins: Int, val total: Int) {
    val rate: Int get() = if (total == 0) 0 else Math.round(wins * 100f / total)
}

data class ScanStats(
    val tradeSignals: Int,      // UP/DOWN scans in history
    val recorded: Int,          // of those, scans with a recorded outcome
    val wins: Int,
    val byExpiry: List<OutcomeGroup>,
    val byRisk: List<OutcomeGroup>
) {
    val rate: Int get() = if (recorded == 0) 0 else Math.round(wins * 100f / recorded)
    /** Below this many recorded results the percentage is mostly noise and must not be shown as a rate. */
    val enoughData: Boolean get() = recorded >= MIN_RESULTS

    companion object {
        const val MIN_RESULTS = 20
        const val MIN_GROUP = 10

        fun from(scans: List<ScanResult>): ScanStats {
            val trades = scans.filter { it.signal != SignalType.NO_TRADE }
            val done = trades.filter { it.outcome == ScanResult.OUTCOME_WIN || it.outcome == ScanResult.OUTCOME_LOSS }
            fun group(key: (ScanResult) -> String): List<OutcomeGroup> =
                done.groupBy { key(it).ifBlank { "?" } }
                    .map { (k, v) -> OutcomeGroup(k, v.count { it.outcome == ScanResult.OUTCOME_WIN }, v.size) }
                    .sortedBy { it.label }
            return ScanStats(
                tradeSignals = trades.size,
                recorded = done.size,
                wins = done.count { it.outcome == ScanResult.OUTCOME_WIN },
                byExpiry = group { it.expiry },
                byRisk = group { it.riskLevel }
            )
        }
    }
}
