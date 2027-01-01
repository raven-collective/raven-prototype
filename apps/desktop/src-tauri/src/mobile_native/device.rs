//! Small jobs Android does for the page: notifications, staying connected in the
//! background, and putting a finished file in the phone's Downloads.

use std::{fs, io::Write, path::PathBuf};

use base64::Engine;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

#[tauri::command]
pub async fn mobile_native_notify(
    app: AppHandle,
    title: String,
    body: String,
) -> Result<bool, String> {
    raven_mobile_native::notify(&app, title, body).await
}

#[tauri::command]
pub async fn mobile_native_stay_reachable(app: AppHandle, on: bool) -> Result<bool, String> {
    raven_mobile_native::stay_reachable(&app, on).await
}

fn part(app: &AppHandle, id: Uuid) -> Result<PathBuf, String> {
    let folder = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("saving");
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    Ok(folder.join(id.to_string()))
}

/// Adds the next piece of a file the page holds. With `last`, the file goes to Downloads.
/// The page keeps the bytes in the WebView, which Android gives no way to save from.
#[tauri::command]
pub async fn mobile_native_save(
    app: AppHandle,
    id: Uuid,
    data: String,
    name: String,
    content_type: String,
    last: bool,
) -> Result<(), String> {
    let path = part(&app, id)?;
    let write = || -> Result<(), String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|e| e.to_string())?;
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| file.write_all(&bytes))
            .map_err(|e| e.to_string())
    };
    let result = match write() {
        Ok(()) if !last => return Ok(()),
        Ok(()) => {
            // The name comes from whoever sent the file: no folders in it.
            let name: String = name
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("file")
                .trim_start_matches('.')
                .to_string();
            let name = if name.is_empty() { "file".into() } else { name };
            raven_mobile_native::save_to_downloads(
                &app,
                path.to_string_lossy().into_owned(),
                name,
                content_type,
            )
            .await
        }
        Err(error) => Err(error),
    };
    let _ = fs::remove_file(&path);
    result
}
