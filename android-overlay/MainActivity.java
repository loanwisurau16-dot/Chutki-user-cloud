package com.chutki.user;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        CustomerAppUpdateChecker.checkForUpdate(this);
    }
    @Override protected void onResume() {
        super.onResume();
        CustomerAppUpdateChecker.resumePendingInstall(this);
    }
}
