use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    LogicalSize, Manager, RunEvent, Size, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

fn show_and_focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let is_visible = window.is_visible().unwrap_or(false);
        let is_minimized = window.is_minimized().unwrap_or(false);
        if is_visible && !is_minimized {
            let _ = window.hide();
        } else {
            show_and_focus_main_window(app);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_main_window(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            // 1. 建立系統列／選單列常駐選單（窄視窗陪伴模式 vs 雙欄展開模式）
            let toggle_item =
                MenuItem::with_id(app, "toggle", "顯示 / 隱藏 TCQ 視窗 (⌘⇧K)", true, None::<&str>)?;
            let compact_item =
                MenuItem::with_id(app, "compact", "切換為角落窄視窗 (390×700)", true, None::<&str>)?;
            let wide_item =
                MenuItem::with_id(app, "wide", "展開為雙欄對話視窗 (960×720)", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item =
                MenuItem::with_id(app, "quit", "完全結束 TCQ", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[&toggle_item, &compact_item, &wide_item, &sep, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("TCQ — 端對端加密常駐陪伴視窗")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_main_window(app),
                    "compact" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.set_size(Size::Logical(LogicalSize::new(390.0, 700.0)));
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "wide" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.set_size(Size::Logical(LogicalSize::new(960.0, 720.0)));
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            // 2. 註冊全域喚醒快捷鍵（macOS: Cmd+Shift+K / Windows & Linux: Ctrl+Shift+K）
            #[cfg(target_os = "macos")]
            let primary_mod = Modifiers::SUPER;
            #[cfg(not(target_os = "macos"))]
            let primary_mod = Modifiers::CONTROL;

            let shortcut = Shortcut::new(Some(primary_mod | Modifiers::SHIFT), Code::KeyK);
            if let Err(err) = app.global_shortcut().register(shortcut) {
                eprintln!(
                    "[TCQ Desktop] 全域快捷鍵註冊未成功（可能已被其他應用程式佔用，仍可由系統列或 Dock 圖示喚醒）: {err}"
                );
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // 點擊視窗關閉鈕時自動退入系統列背景常駐掛機，不中斷加密 WebSocket 連線
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("建立 TCQ 桌面常駐視窗實例時發生錯誤");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen {
            has_visible_windows,
            ..
        } = event
        {
            if !has_visible_windows {
                show_and_focus_main_window(app_handle);
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
}
