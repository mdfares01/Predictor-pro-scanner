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

        const val STREAK_LIMIT = 3
        const val STALE_SECONDS = 30
        const val WEAK_RATE = 55

        /** scans are newest first. Counts consecutive recorded losses from the most recent recorded trade. */
        fun lossStreak(scans: List<ScanResult>): Int {
            var n = 0
            for (s in scans) {
                if (s.signal == SignalType.NO_TRADE) continue
                when (s.outcome) {
                    ScanResult.OUTCOME_LOSS -> n++
                    ScanResult.OUTCOME_WIN -> return n
                    else -> continue   // not recorded yet: skip
                }
            }
            return n
        }

        /** The user's own past win rate for the same duration + risk level, only when there are enough results. */
        fun pastRate(scans: List<ScanResult>, expiry: String, risk: String): OutcomeGroup? {
            if (expiry.isBlank() || risk.isBlank()) return null
            val same = scans.filter {
                it.signal != SignalType.NO_TRADE && it.expiry == expiry && it.riskLevel == risk &&
                    (it.outcome == ScanResult.OUTCOME_WIN || it.outcome == ScanResult.OUTCOME_LOSS)
            }
            if (same.size < MIN_GROUP) return null
            return OutcomeGroup("$expiry/$risk", same.count { it.outcome == ScanResult.OUTCOME_WIN }, same.size)
        }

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
