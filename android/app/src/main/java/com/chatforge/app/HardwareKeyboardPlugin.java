package com.chatforge.app;

import android.content.Context;
import android.content.res.Configuration;
import android.hardware.input.InputManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.InputDevice;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Tells the web app whether a physical (Bluetooth/USB) keyboard is connected, so it can stop
 * the on-screen keyboard from popping up over the chat. Emits "change" when one connects or disconnects.
 */
@CapacitorPlugin(name = "HardwareKeyboard")
public class HardwareKeyboardPlugin extends Plugin {

    private InputManager inputManager;
    private boolean lastConnected;

    private final InputManager.InputDeviceListener deviceListener = new InputManager.InputDeviceListener() {
        @Override public void onInputDeviceAdded(int deviceId) { report(); }
        @Override public void onInputDeviceRemoved(int deviceId) { report(); }
        @Override public void onInputDeviceChanged(int deviceId) { report(); }
    };

    @Override
    public void load() {
        inputManager = (InputManager) getContext().getSystemService(Context.INPUT_SERVICE);
        if (inputManager != null) inputManager.registerInputDeviceListener(deviceListener, new Handler(Looper.getMainLooper()));
        lastConnected = isConnected();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        result.put("connected", isConnected());
        call.resolve(result);
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        super.handleOnConfigurationChanged(newConfig);
        report();
    }

    @Override
    protected void handleOnDestroy() {
        if (inputManager != null) inputManager.unregisterInputDeviceListener(deviceListener);
        super.handleOnDestroy();
    }

    private void report() {
        boolean connected = isConnected();
        if (connected == lastConnected) return;
        lastConnected = connected;
        JSObject data = new JSObject();
        data.put("connected", connected);
        notifyListeners("change", data);
    }

    /** True if Android reports an attached hardware keyboard, or a real (non-virtual) full keyboard device exists. */
    private boolean isConnected() {
        Configuration config = getContext().getResources().getConfiguration();
        if (config.keyboard == Configuration.KEYBOARD_QWERTY && config.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO) return true;
        for (int id : InputDevice.getDeviceIds()) {
            InputDevice device = InputDevice.getDevice(id);
            if (device == null || device.isVirtual()) continue;
            if (device.getKeyboardType() != InputDevice.KEYBOARD_TYPE_ALPHABETIC) continue;
            // Built-in key devices (volume/power buttons) aren't alphabetic; external ones are what we want.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !device.isExternal()) continue;
            return true;
        }
        return false;
    }
}
