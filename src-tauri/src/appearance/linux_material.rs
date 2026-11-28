// Copyright (C) 2026 Devyy contributors
// SPDX-License-Identifier: GPL-3.0-only

use gtk::prelude::*;
use raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle};
use std::cell::RefCell;
use std::ptr::NonNull;
use wayland_client::{
    backend::{Backend, ObjectId},
    delegate_noop,
    globals::{registry_queue_init, GlobalListContents},
    protocol::{
        wl_compositor::WlCompositor, wl_region::WlRegion, wl_registry, wl_surface::WlSurface,
    },
    Connection, Dispatch, Proxy, QueueHandle, WEnum,
};
use wayland_protocols::ext::background_effect::v1::client::{
    ext_background_effect_manager_v1::{self as manager, ExtBackgroundEffectManagerV1},
    ext_background_effect_surface_v1::ExtBackgroundEffectSurfaceV1,
};

thread_local! {
    // Devyy has one main window. Clear this as soon as GTK unrealizes its surface.
    static WAYLAND_BLUR: RefCell<Option<Option<WaylandBlur>>> = const { RefCell::new(None) };
}

pub(super) fn apply(window: &tauri::WebviewWindow, enabled: bool) -> &'static str {
    let Ok(gtk_window) = window.gtk_window() else {
        return "solid";
    };
    let translucent = enabled
        && GtkWindowExt::screen(&gtk_window)
            .is_some_and(|screen| screen.is_composited() && screen.rgba_visual().is_some());
    let handles = (
        window.display_handle().map(|handle| handle.as_raw()),
        window.window_handle().map(|handle| handle.as_raw()),
    );
    match handles {
        (Ok(RawDisplayHandle::Wayland(display)), Ok(RawWindowHandle::Wayland(window))) => {
            let blurred = WAYLAND_BLUR.with_borrow_mut(|state| {
                if translucent && state.is_none() {
                    *state = Some(WaylandBlur::new(display.display, window.surface));
                    gtk_window.connect_unrealize(|_| {
                        WAYLAND_BLUR.with_borrow_mut(|state| *state = None);
                    });
                }
                state
                    .as_mut()
                    .and_then(Option::as_mut)
                    .is_some_and(|blur| blur.set_enabled(translucent))
            });
            // GTK owns wl_surface.commit. Schedule a redraw to apply the pending region.
            gtk_window.queue_draw();
            if translucent && blurred {
                return "vibrancy";
            }
        }
        (Ok(RawDisplayHandle::Xlib(display)), Ok(RawWindowHandle::Xlib(window))) => {
            if let (Some(display), Ok(xlib)) = (display.display, x11_dl::xlib::Xlib::open()) {
                // KWin consumes this property on X11. Other compositors may
                // apply their own blur policy to transparent windows.
                unsafe {
                    let display = display.as_ptr().cast();
                    let atom = (xlib.XInternAtom)(
                        display,
                        c"_KDE_NET_WM_BLUR_BEHIND_REGION".as_ptr(),
                        i32::from(!translucent),
                    );
                    if atom != 0 {
                        if translucent {
                            (xlib.XChangeProperty)(
                                display,
                                window.window,
                                atom,
                                x11_dl::xlib::XA_CARDINAL,
                                32,
                                x11_dl::xlib::PropModeReplace,
                                std::ptr::null(),
                                0,
                            );
                        } else {
                            (xlib.XDeleteProperty)(display, window.window, atom);
                        }
                        (xlib.XFlush)(display);
                    }
                }
            }
        }
        _ => {}
    }
    if translucent {
        "translucent"
    } else {
        "solid"
    }
}

struct WaylandBlur {
    effect: ExtBackgroundEffectSurfaceV1,
    region: WlRegion,
    _connection: Connection,
    enabled: bool,
}

impl WaylandBlur {
    fn new(display: NonNull<std::ffi::c_void>, surface: NonNull<std::ffi::c_void>) -> Option<Self> {
        // GTK retains ownership of both handles for the lifetime of the window.
        let backend = unsafe { Backend::from_foreign_display(display.as_ptr().cast()) };
        let connection = Connection::from_backend(backend);
        let id =
            unsafe { ObjectId::from_ptr(WlSurface::interface(), surface.as_ptr().cast()) }.ok()?;
        let surface = WlSurface::from_id(&connection, id).ok()?;
        let (globals, mut queue) = registry_queue_init::<Capabilities>(&connection).ok()?;
        let handle = queue.handle();
        let manager: ExtBackgroundEffectManagerV1 = globals.bind(&handle, 1..=1, ()).ok()?;
        let mut capabilities = Capabilities::default();
        let supported = queue.roundtrip(&mut capabilities).is_ok() && capabilities.blur;
        if !supported {
            manager.destroy();
            return None;
        }
        let compositor: WlCompositor = globals.bind(&handle, 1..=1, ()).ok()?;
        let region = compositor.create_region(&handle, ());
        // The compositor clips the blur to the surface, including after resize.
        region.add(0, 0, i32::MAX, i32::MAX);
        let effect = manager.get_background_effect(&surface, &handle, ());
        manager.destroy();
        Some(Self {
            effect,
            region,
            _connection: connection,
            enabled: false,
        })
    }

    fn set_enabled(&mut self, enabled: bool) -> bool {
        if enabled != self.enabled {
            self.effect.set_blur_region(enabled.then_some(&self.region));
            self.enabled = enabled;
        }
        enabled
    }
}

impl Drop for WaylandBlur {
    fn drop(&mut self) {
        self.effect.destroy();
        self.region.destroy();
    }
}

#[derive(Default)]
struct Capabilities {
    blur: bool,
}

delegate_noop!(Capabilities: ignore WlCompositor);
delegate_noop!(Capabilities: ignore WlRegion);
delegate_noop!(Capabilities: ignore ExtBackgroundEffectSurfaceV1);
impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Capabilities {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ExtBackgroundEffectManagerV1, ()> for Capabilities {
    fn event(
        state: &mut Self,
        _: &ExtBackgroundEffectManagerV1,
        event: manager::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let manager::Event::Capabilities {
            flags: WEnum::Value(flags),
        } = event
        {
            state.blur = flags.contains(manager::Capability::Blur);
        }
    }
}
