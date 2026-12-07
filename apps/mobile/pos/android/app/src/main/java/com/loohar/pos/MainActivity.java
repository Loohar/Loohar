package com.loohar.pos;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.loohar.pos.printing.EscposTcpPlugin;
import com.loohar.pos.printing.SunmiInnerPrinterPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SunmiInnerPrinterPlugin.class);
        registerPlugin(EscposTcpPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
