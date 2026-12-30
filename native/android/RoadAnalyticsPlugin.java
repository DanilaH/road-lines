package com.danilah.roadlines;

import android.util.Log;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.JSObject;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.appmetrica.analytics.AppMetrica;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONObject;

@CapacitorPlugin(name = "RoadAnalytics")
public class RoadAnalyticsPlugin extends Plugin {
    private static final Set<String> EVENTS = new HashSet<>(Arrays.asList(
        "app_ready", "startup_error", "level_start", "first_move", "level_complete", "level_exit", "level_pause", "level_reset",
        "hint_request", "hint_result", "hint_spent", "hint_repeat", "theme_purchase", "theme_selected", "wheel_reward",
        "save_error", "save_conflict", "language_change", "ad_offer", "ad_event", "ad_reward_granted",
        "hint_purchase", "result_continue", "ad_next_level"));
    private static final Set<String> KEYS = new HashSet<>(Arrays.asList(
        "schema", "language", "reason", "level_id", "level_version", "set_id", "cells", "finish", "walls", "checkpoints",
        "attempt", "resumed", "replay", "active_ms", "first_clear", "reward", "resets", "undo_cells", "filled", "outcome",
        "remaining", "theme", "price", "sector", "amount", "recovered", "operation", "saved",
        "placement", "format", "phase", "count"));
    // Process-local totals only. The monitor is never held during an SDK/bridge call.
    // Cap individual counters to avoid overflow; no payload or arbitrary string is retained.
    private static final int COUNTER_LIMIT = 1_000_000_000;
    private enum Outcome { REJECTED, DISABLED, SDK_CALL_RETURNED, SDK_ERROR }
    private final Object diagnosticsLock = new Object();
    private int rejected, disabled, sdkCallReturned, sdkErrors;
    private static int increment(int n) { return n < COUNTER_LIMIT ? n + 1 : COUNTER_LIMIT; }
    private void record(Outcome outcome) {
        synchronized (diagnosticsLock) {
            switch (outcome) {
                case REJECTED: rejected = increment(rejected); break;
                case DISABLED: disabled = increment(disabled); break;
                case SDK_CALL_RETURNED: sdkCallReturned = increment(sdkCallReturned); break;
                case SDK_ERROR: sdkErrors = increment(sdkErrors); break;
            }
        }
    }
    @PluginMethod public void status(PluginCall call) {
        Log.i("RoadQaInit", "native_status_begin");
        String state = RoadApplication.analyticsState();
        JSObject result = new JSObject();
        result.put("enabled", "enabled".equals(state));
        result.put("state", state);
        synchronized (diagnosticsLock) {
            long accepted = (long) disabled + sdkCallReturned + sdkErrors;
            result.put("completed", accepted + rejected);
            result.put("accepted", accepted);
            result.put("rejected", rejected);
            result.put("disabled", disabled);
            result.put("sdkCallReturned", sdkCallReturned);
            result.put("sdkErrors", sdkErrors);
        }
        call.resolve(result);
        Log.i("RoadQaInit", "native_status_resolved");
    }
    private void reject(PluginCall call, String reason) {
        record(Outcome.REJECTED);
        call.reject(reason);
    }
    private void resolveOutcome(PluginCall call, Outcome outcome) {
        record(outcome);
        JSObject result = new JSObject();
        // "sdk_call_returned" is ONLY local invocation success, never server delivery.
        result.put("outcome", outcome == Outcome.DISABLED ? "disabled"
            : outcome == Outcome.SDK_CALL_RETURNED ? "sdk_call_returned" : "sdk_error");
        call.resolve(result);
    }
    @PluginMethod public void report(PluginCall call) {
        String event = call.getString("event", ""); JSObject params = call.getObject("params", new JSObject());
        if (!EVENTS.contains(event) || params.length() > 24) { reject(call, "Invalid analytics event"); return; }
        java.util.Iterator<String> keys = params.keys();
        while (keys.hasNext()) {
            String key = keys.next(); Object value = params.opt(key);
            if (!KEYS.contains(key) || !(value instanceof String || value instanceof Number || value instanceof Boolean)
                || (value instanceof String && ((String) value).length() > 80)) { reject(call, "Invalid analytics parameters"); return; }
        }
        if (!RoadApplication.analyticsEnabled()) {
            resolveOutcome(call, Outcome.DISABLED);
            return;
        }
        Outcome outcome;
        try {
            Log.i("RoadQaInit", "sdk_report_begin");
            AppMetrica.reportEvent(event, params.toString());
            outcome = Outcome.SDK_CALL_RETURNED;
            Log.i("RoadQaInit", "sdk_report_returned");
        } catch (RuntimeException ignored) {
            outcome = Outcome.SDK_ERROR;
            Log.i("RoadQaInit", "sdk_report_error");
        }
        // Analytics remains best-effort and cannot veto save, reward, navigation or gameplay.
        resolveOutcome(call, outcome);
    }
}
