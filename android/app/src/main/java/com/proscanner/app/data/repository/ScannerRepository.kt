package com.proscanner.app.data.repository

import android.content.Context
import android.content.SharedPreferences
import com.proscanner.app.data.api.GeminiAnalysisService
import com.proscanner.app.data.model.ScanResult
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import java.io.IOException

class ScannerRepository(
    private val apiService: GeminiAnalysisService = GeminiAnalysisService()
) {
    companion object {
        private const val PREFS_NAME = "pro_scanner_prefs"
        private const val KEY_BACKEND_URL = "backend_url"
        private const val KEY_LANGUAGE = "language"
        private const val KEY_EXPIRY = "trade_expiry"
        val EXPIRY_OPTIONS = listOf("1m", "2m", "3m", "5m", "15m")
        const val DEFAULT_EXPIRY = "2m"
        private const val KEY_TIMEFRAME = "chart_timeframe"
        const val TIMEFRAME_AUTO = "Auto"
        val TIMEFRAME_OPTIONS = listOf(TIMEFRAME_AUTO, "15s", "30s", "1m", "5m", "15m")
        private const val KEY_HISTORY = "scan_history_json"
        private const val MAX_HISTORY = 150
        private val historyJson = Json { ignoreUnknownKeys = true }

        val shared: ScannerRepository by lazy { ScannerRepository() }
    }

    private var prefs: SharedPreferences? = null

    private val _recentScans = MutableStateFlow<List<ScanResult>>(emptyList())
    val recentScans: StateFlow<List<ScanResult>> = _recentScans.asStateFlow()

    private val _isBackendConnected = MutableStateFlow(false)
    val isBackendConnected: StateFlow<Boolean> = _isBackendConnected.asStateFlow()

    private val _backendUrl = MutableStateFlow(apiService.getBaseUrl())
    val backendUrl: StateFlow<String> = _backendUrl.asStateFlow()

    private val _isBackendConfigured = MutableStateFlow(apiService.isConfigured())
    val isBackendConfigured: StateFlow<Boolean> = _isBackendConfigured.asStateFlow()

    private val _backendStatusDetail = MutableStateFlow<String?>(apiService.validateConfigurationError())
    val backendStatusDetail: StateFlow<String?> = _backendStatusDetail.asStateFlow()

    // "en" or "bn" — persisted, and used for the language of AI scan results
    private val _language = MutableStateFlow("en")
    val language: StateFlow<String> = _language.asStateFlow()

    private val _isCaptureActive = MutableStateFlow(false)
    val isCaptureActive: StateFlow<Boolean> = _isCaptureActive.asStateFlow()

    @Synchronized
    fun initPersistence(context: Context) {
        if (prefs == null) {
            prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs?.getString(KEY_EXPIRY, null)?.takeIf { it in EXPIRY_OPTIONS }?.let { _expiry.value = it }
            prefs?.getString(KEY_TIMEFRAME, null)?.takeIf { it in TIMEFRAME_OPTIONS }?.let { _timeframe.value = it }
            prefs?.getString(KEY_LANGUAGE, null)?.takeIf { it == "en" || it == "bn" }?.let {
                _language.value = it
            }
            try {
                prefs?.getString(KEY_HISTORY, null)?.let { raw ->
                    _recentScans.value = historyJson.decodeFromString(ListSerializer(ScanResult.serializer()), raw)
                }
            } catch (_: Exception) {
                prefs?.edit()?.remove(KEY_HISTORY)?.apply()
            }
            val savedUrl = prefs?.getString(KEY_BACKEND_URL, null)
            if (savedUrl != null) {
                if (GeminiAnalysisService.isValidBackendUrl(savedUrl)) {
                    apiService.setBaseUrl(savedUrl)
                } else {
                    apiService.setBaseUrl("")
                    prefs?.edit()?.remove(KEY_BACKEND_URL)?.apply()
                }
            }
            syncConfigState()
        }
    }

    private fun syncConfigState() {
        _backendUrl.value = apiService.getBaseUrl()
        _isBackendConfigured.value = apiService.isConfigured()
        if (!apiService.isConfigured()) {
            _isBackendConnected.value = false
            _backendStatusDetail.value = apiService.validateConfigurationError()
        }
    }

    fun isBackendConfigured(): Boolean = apiService.isConfigured()

    private val _timeframe = MutableStateFlow(TIMEFRAME_AUTO)
    val timeframe: StateFlow<String> = _timeframe.asStateFlow()

    fun setTimeframe(value: String) {
        val safe = if (value in TIMEFRAME_OPTIONS) value else TIMEFRAME_AUTO
        _timeframe.value = safe
        prefs?.edit()?.putString(KEY_TIMEFRAME, safe)?.apply()
    }

    private val _expiry = MutableStateFlow(DEFAULT_EXPIRY)
    val expiry: StateFlow<String> = _expiry.asStateFlow()

    fun setExpiry(value: String) {
        val safe = if (value in EXPIRY_OPTIONS) value else DEFAULT_EXPIRY
        _expiry.value = safe
        prefs?.edit()?.putString(KEY_EXPIRY, safe)?.apply()
    }

    /** Records the user's own win/loss entry for a scan ("" clears it). Persisted with the history. */
    fun setOutcome(scanId: String, outcome: String) {
        val safe = if (outcome == ScanResult.OUTCOME_WIN || outcome == ScanResult.OUTCOME_LOSS) outcome else ""
        _recentScans.value = _recentScans.value.map { if (it.id == scanId) it.copy(outcome = safe) else it }
        try {
            prefs?.edit()?.putString(
                KEY_HISTORY,
                historyJson.encodeToString(ListSerializer(ScanResult.serializer()), _recentScans.value)
            )?.apply()
        } catch (_: Exception) { /* best-effort */ }
    }

    fun setLanguage(lang: String) {
        val safe = if (lang == "bn") "bn" else "en"
        _language.value = safe
        prefs?.edit()?.putString(KEY_LANGUAGE, safe)?.apply()
    }

    fun setCaptureActive(active: Boolean) {
        _isCaptureActive.value = active
    }

    suspend fun analyzeChartScreenshot(base64Image: String, language: String = _language.value): Result<ScanResult> {
        val configError = apiService.validateConfigurationError()
        if (configError != null) {
            _isBackendConnected.value = false
            _isBackendConfigured.value = false
            _backendStatusDetail.value = configError
            return Result.failure(IOException(configError))
        }

        val result = apiService.analyzeChart(base64Image, language, _expiry.value, _timeframe.value.takeIf { it != TIMEFRAME_AUTO } ?: "")
        if (result.isSuccess) {
            val scan = result.getOrThrow()
            _recentScans.value = (listOf(scan) + _recentScans.value).take(MAX_HISTORY)
            try {
                prefs?.edit()?.putString(
                    KEY_HISTORY,
                    historyJson.encodeToString(ListSerializer(ScanResult.serializer()), _recentScans.value)
                )?.apply()
            } catch (_: Exception) { /* history persistence is best-effort */ }
            _isBackendConnected.value = true
            _backendStatusDetail.value = null
        } else {
            _isBackendConnected.value = false
            _backendStatusDetail.value = result.exceptionOrNull()?.localizedMessage
        }
        return result
    }

    fun setBackendUrl(url: String) {
        val normalized = GeminiAnalysisService.normalizeUrl(url)
        if (normalized.isEmpty()) {
            apiService.setBaseUrl("")
            prefs?.edit()?.remove(KEY_BACKEND_URL)?.apply()
        } else {
            apiService.setBaseUrl(normalized)
            if (GeminiAnalysisService.isValidBackendUrl(normalized)) {
                prefs?.edit()?.putString(KEY_BACKEND_URL, normalized)?.apply()
            } else {
                prefs?.edit()?.remove(KEY_BACKEND_URL)?.apply()
            }
        }
        _isBackendConnected.value = false
        syncConfigState()
    }

    fun getBackendUrl(): String = apiService.getBaseUrl()

    suspend fun checkBackendHealth(): Boolean {
        val health = apiService.checkHealthDetailed()
        _isBackendConfigured.value = apiService.isConfigured()
        _isBackendConnected.value = health.isConnected
        _backendStatusDetail.value = health.errorDetail
        return health.isConnected
    }
}
