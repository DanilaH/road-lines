package com.danilah.roadlines;

import android.app.Application;
import android.util.Log;
import io.appmetrica.analytics.AppMetrica;
import io.appmetrica.analytics.AppMetricaConfig;
import java.nio.charset.StandardCharsets;
import java.io.InputStream;
import org.json.JSONObject;

/** One initialization per process, before the Capacitor bridge can send events. */
public class RoadApplication extends Application {
    // A local, categorical diagnostic only: never include key, payload, or exception text.
    private static volatile String analyticsState = "not_initialized";
    public static String analyticsState() { return analyticsState; }
    public static boolean analyticsEnabled() { return "enabled".equals(analyticsState); }

    @Override public void onCreate() {
        Log.i("RoadQaInit", "application_enter");
        super.onCreate();
        Log.i("RoadQaInit", "application_super_returned");
        final String key;
        try (InputStream in = getAssets().open("road-analytics.json")) {
            java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[1024]; int count;
            while ((count = in.read(buffer)) != -1) bytes.write(buffer, 0, count);
            key = new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8)).optString("apiKey", "");
        } catch (Exception ignored) {
            analyticsState = "configuration_error";
            Log.i("RoadQaInit", "configuration_error");
            return;
        }
        if (key.isEmpty()) {
            analyticsState = "no_config";
            Log.i("RoadQaInit", "no_config");
            return;
        }
        Log.i("RoadQaInit", "config_loaded");
        try {
            AppMetricaConfig config = AppMetricaConfig.newConfigBuilder(key)
                .withLocationTracking(false).withAdvIdentifiersTracking(false)
                .withCrashReporting(false).withNativeCrashReporting(false)
                // QA ONLY: synthetic SDK configuration with the sending path disabled at activation.
                // This branch must never be used for release or online provider testing.
                .withDataSendingEnabled(false).build();
            Log.i("RoadQaInit", "activate_begin");
            AppMetrica.activate(this, config);
            Log.i("RoadQaInit", "activate_returned");
        } catch (RuntimeException ignored) {
            analyticsState = "activation_error";
            Log.i("RoadQaInit", "activation_error");
            return;
        }
        try {
            Log.i("RoadQaInit", "auto_tracking_begin");
            AppMetrica.enableActivityAutoTracking(this);
            analyticsState = "enabled";
            Log.i("RoadQaInit", "auto_tracking_returned");
        } catch (RuntimeException ignored) {
            analyticsState = "activity_tracking_error";
            Log.i("RoadQaInit", "activity_tracking_error");
        }
    }
}
