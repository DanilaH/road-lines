package com.danilah.roadlines;

import android.os.Bundle;
import android.util.Log;
import android.view.View;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

/** Insets belong to the native root once; the contained WebView uses its safe bounds. */
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        Log.i("RoadQaInit", "activity_enter");
        registerPlugin(RoadFeedbackPlugin.class);
        registerPlugin(RoadAnalyticsPlugin.class);
        registerPlugin(RoadAdsPlugin.class);
        Log.i("RoadQaInit", "activity_super_begin");
        super.onCreate(savedInstanceState);
        Log.i("RoadQaInit", "activity_super_returned");
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView())
            .setAppearanceLightStatusBars(true);
        WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView())
            .setAppearanceLightNavigationBars(true);
        View content = findViewById(android.R.id.content);
        content.setBackgroundColor(0xfffafaf8);
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, windowInsets) -> {
            Insets safe = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);
        Log.i("RoadQaInit", "activity_create_returned");
    }
    @Override public void onResume() {
        super.onResume();
        Log.i("RoadQaInit", "activity_resumed");
    }
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) Log.i("RoadQaInit", "activity_focus_true");
    }
}
