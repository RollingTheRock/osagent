// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

//! AI HTTP Proxy Commands
//!
//! Proxies AI provider API calls through the Rust backend to bypass
//! browser CORS restrictions. Essential for local providers like
//! LM Studio, Ollama, and any OpenAI-compatible server.
//!
//! Security:
//! - Only HTTP/HTTPS URLs allowed (prevents file:// SSRF)
//! - Non-streaming response body capped at 10 MB
//! - Streaming channel auto-closes on frontend disconnect

use base64::{Engine as _, engine::general_purpose::STANDARD};
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;
use tauri::ipc::Channel;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_util::sync::CancellationToken;

/// Maximum response body size for non-streaming requests (10 MB)
const MAX_RESPONSE_SIZE: usize = 10 * 1024 * 1024;

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

/// Response from a non-streaming AI fetch
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiFetchResponse {
    pub status: u16,
    pub body: String,
}

/// Response from an audio transcription request.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranscriptionResponse {
    pub status: u16,
    pub text: String,
}

/// Binary-safe HTTP response for plugin API calls.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_base64: String,
}

/// Chunk events for streaming AI fetch
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AiStreamEvent {
    /// HTTP status code (sent first, before any data)
    Status { code: u16 },
    /// A chunk of response body data
    Data { data: String },
    /// An error occurred during streaming
    Error { message: String },
}

/// Registry of in-flight streaming requests that can be cancelled.
pub type AiStreamCancelRegistry = Arc<DashMap<String, CancellationToken>>;

// ═══════════════════════════════════════════════════════════════════════════
// Validation
// ═══════════════════════════════════════════════════════════════════════════

/// Validate that the URL uses HTTP or HTTPS scheme only.
fn validate_url(url: &str) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Only HTTP and HTTPS URLs are supported".into());
    }
    Ok(())
}

fn extract_transcription_text(body: &str) -> String {
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(text) = json.get("text").and_then(|v| v.as_str()) {
            return text.trim().to_string();
        }
        if let Some(text) = json.get("transcript").and_then(|v| v.as_str()) {
            return text.trim().to_string();
        }
        if let Some(text) = json.get("output_text").and_then(|v| v.as_str()) {
            return text.trim().to_string();
        }
        if let Some(message) = json
            .get("error")
            .and_then(|v| v.get("message"))
            .and_then(|v| v.as_str())
        {
            return message.trim().to_string();
        }
        if let Some(message) = json.get("message").and_then(|v| v.as_str()) {
            return message.trim().to_string();
        }
    }

    body.trim().to_string()
}

fn map_mime_to_dashscope_format(mime_type: &str) -> &'static str {
    let mime = mime_type.to_lowercase();
    if mime.contains("wav") {
        "wav"
    } else if mime.contains("mpeg") || mime.contains("mp3") {
        "mp3"
    } else if mime.contains("opus") || mime.contains("webm") {
        "opus"
    } else if mime.contains("aac") || mime.contains("mp4") {
        "aac"
    } else if mime.contains("amr") {
        "amr"
    } else {
        "wav"
    }
}

/// Build a reqwest request from common parameters.
fn build_request(
    client: &reqwest::Client,
    url: &str,
    method: &str,
    headers: &HashMap<String, String>,
    body: Option<String>,
) -> Result<reqwest::RequestBuilder, String> {
    let mut builder = match method.to_uppercase().as_str() {
        "GET" => client.get(url),
        "POST" => client.post(url),
        "PUT" => client.put(url),
        "DELETE" => client.delete(url),
        "PATCH" => client.patch(url),
        other => return Err(format!("Unsupported HTTP method: {}", other)),
    };

    for (key, value) in headers {
        builder = builder.header(key.as_str(), value.as_str());
    }

    if let Some(body_str) = body {
        builder = builder.body(body_str);
    }

    Ok(builder)
}

fn build_request_binary(
    client: &reqwest::Client,
    url: &str,
    method: &str,
    headers: &HashMap<String, String>,
    body: Option<Vec<u8>>,
) -> Result<reqwest::RequestBuilder, String> {
    let mut builder = match method.to_uppercase().as_str() {
        "GET" => client.get(url),
        "POST" => client.post(url),
        "PUT" => client.put(url),
        "DELETE" => client.delete(url),
        "PATCH" => client.patch(url),
        "MKCOL" => client.request(
            reqwest::Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?,
            url,
        ),
        "PROPFIND" => client.request(
            reqwest::Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?,
            url,
        ),
        "HEAD" => client.head(url),
        other => return Err(format!("Unsupported HTTP method: {}", other)),
    };

    for (key, value) in headers {
        builder = builder.header(key.as_str(), value.as_str());
    }

    if let Some(body_bytes) = body {
        builder = builder.body(body_bytes);
    }

    Ok(builder)
}

// ═══════════════════════════════════════════════════════════════════════════
// Tauri Commands
// ═══════════════════════════════════════════════════════════════════════════

/// Non-streaming HTTP fetch for AI API calls (bypasses browser CORS).
///
/// Used for model listing, model details, and other non-streaming API calls.
#[tauri::command]
pub async fn ai_fetch(
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<AiFetchResponse, String> {
    validate_url(&url)?;

    tracing::debug!(
        "[ai_fetch] {} {} (timeout: {:?}ms)",
        method,
        url,
        timeout_ms
    );

    let client = reqwest::Client::new();
    let mut builder = build_request(&client, &url, &method, &headers, body)?;

    if let Some(ms) = timeout_ms {
        if ms > 0 {
            builder = builder.timeout(std::time::Duration::from_millis(ms));
        }
    }

    let response = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {}", e))?;

    let status = response.status().as_u16();
    tracing::debug!("[ai_fetch] {} {} → {}", method, url, status);

    // Read body with size limit
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read response body: {}", e))?;

    if bytes.len() > MAX_RESPONSE_SIZE {
        return Err(format!(
            "Response too large: {} bytes (max {} bytes)",
            bytes.len(),
            MAX_RESPONSE_SIZE
        ));
    }

    let body = String::from_utf8_lossy(&bytes).to_string();

    Ok(AiFetchResponse { status, body })
}

/// Audio transcription request for OpenAI-compatible `/audio/transcriptions`.
#[tauri::command]
pub async fn ai_transcribe_audio(
    url: String,
    headers: HashMap<String, String>,
    audio_base64: String,
    mime_type: String,
    filename: String,
    model: String,
    language: Option<String>,
    prompt: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<AiTranscriptionResponse, String> {
    validate_url(&url)?;

    let audio_bytes = STANDARD
        .decode(audio_base64)
        .map_err(|e| format!("Invalid audio base64 payload: {}", e))?;

    if audio_bytes.is_empty() {
        return Err("Audio payload is empty".into());
    }

    tracing::debug!(
        "[ai_transcribe_audio] POST {} (mime: {}, size: {} bytes, model: {})",
        url,
        mime_type,
        audio_bytes.len(),
        model
    );

    let client = reqwest::Client::new();
    let file_part = reqwest::multipart::Part::bytes(audio_bytes)
        .file_name(filename)
        .mime_str(&mime_type)
        .map_err(|e| format!("Invalid MIME type '{}': {}", mime_type, e))?;

    let mut form = reqwest::multipart::Form::new()
        .part("file", file_part)
        .text("model", model);

    if let Some(lang) = language.map(|value| value.trim().to_string()) {
        if !lang.is_empty() {
            form = form.text("language", lang);
        }
    }

    if let Some(prompt_text) = prompt.map(|value| value.trim().to_string()) {
        if !prompt_text.is_empty() {
            form = form.text("prompt", prompt_text);
        }
    }

    let mut builder = client.post(&url).multipart(form);
    for (key, value) in &headers {
        builder = builder.header(key.as_str(), value.as_str());
    }

    if let Some(ms) = timeout_ms {
        if ms > 0 {
            builder = builder.timeout(std::time::Duration::from_millis(ms));
        }
    }

    let response = builder
        .send()
        .await
        .map_err(|e| format!("Transcription request failed: {}", e))?;

    let status = response.status().as_u16();
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read transcription response: {}", e))?;

    if bytes.len() > MAX_RESPONSE_SIZE {
        return Err(format!(
            "Response too large: {} bytes (max {} bytes)",
            bytes.len(),
            MAX_RESPONSE_SIZE
        ));
    }

    let body = String::from_utf8_lossy(&bytes).to_string();
    let text = extract_transcription_text(&body);

    Ok(AiTranscriptionResponse { status, text })
}

/// DashScope realtime ASR transcription over WebSocket.
#[tauri::command]
pub async fn ai_transcribe_dashscope_realtime(
    ws_url: String,
    headers: HashMap<String, String>,
    audio_base64: String,
    mime_type: String,
    model: String,
    language: Option<String>,
    sample_rate: Option<u32>,
    disfluency_removal_enabled: Option<bool>,
    timeout_ms: Option<u64>,
) -> Result<AiTranscriptionResponse, String> {
    if !ws_url.starts_with("ws://") && !ws_url.starts_with("wss://") {
        return Err("Only WS/WSS URLs are supported".into());
    }

    let audio_bytes = STANDARD
        .decode(audio_base64)
        .map_err(|e| format!("Invalid audio base64 payload: {}", e))?;
    if audio_bytes.is_empty() {
        return Err("Audio payload is empty".into());
    }

    let task_id = uuid::Uuid::new_v4().to_string();
    let format = map_mime_to_dashscope_format(&mime_type);
    let sample_rate = sample_rate.unwrap_or(16_000);
    let removal = disfluency_removal_enabled.unwrap_or(false);
    let timeout_ms = timeout_ms.unwrap_or(75_000).max(10_000);

    tracing::debug!(
        "[ai_transcribe_dashscope_realtime] connect {} (model: {}, format: {}, sample_rate: {}, size: {} bytes)",
        ws_url,
        model,
        format,
        sample_rate,
        audio_bytes.len()
    );

    let mut request = ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("Invalid WebSocket URL: {}", e))?;
    for (key, value) in headers {
        let header_name = reqwest::header::HeaderName::from_bytes(key.as_bytes())
            .map_err(|e| format!("Invalid header name '{}': {}", key, e))?;
        let header_value = reqwest::header::HeaderValue::from_str(&value)
            .map_err(|e| format!("Invalid header value for '{}': {}", key, e))?;
        request.headers_mut().insert(header_name, header_value);
    }

    let (mut ws_stream, _) = connect_async(request)
        .await
        .map_err(|e| format!("Failed to connect DashScope WebSocket: {}", e))?;

    let mut parameters = serde_json::json!({
        "format": format,
        "sample_rate": sample_rate,
        "disfluency_removal_enabled": removal,
    });
    if let Some(lang) = language
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        parameters["language_hints"] = serde_json::json!([lang]);
    }

    let run_task_payload = serde_json::json!({
        "header": {
            "action": "run-task",
            "task_id": task_id,
            "streaming": "duplex",
        },
        "payload": {
            "task_group": "audio",
            "task": "asr",
            "function": "recognition",
            "model": model,
            "parameters": parameters,
            "input": {},
        },
    });
    ws_stream
        .send(Message::Text(run_task_payload.to_string().into()))
        .await
        .map_err(|e| format!("Failed to send run-task message: {}", e))?;

    let mut sent_audio = false;
    let mut finalized_parts: Vec<String> = Vec::new();
    let mut latest_partial = String::new();

    loop {
        let next_msg = timeout(Duration::from_millis(timeout_ms), ws_stream.next())
            .await
            .map_err(|_| "DashScope transcription timed out".to_string())?;

        let Some(message) = next_msg else {
            break;
        };

        let message = message.map_err(|e| format!("WebSocket read error: {}", e))?;
        match message {
            Message::Text(text) => {
                let value: serde_json::Value = serde_json::from_str(&text)
                    .map_err(|e| format!("Invalid JSON event from DashScope: {}", e))?;
                let event = value
                    .get("header")
                    .and_then(|h| h.get("event"))
                    .and_then(|e| e.as_str())
                    .unwrap_or_default();

                match event {
                    "task-started" => {
                        if !sent_audio {
                            ws_stream
                                .send(Message::Binary(audio_bytes.clone().into()))
                                .await
                                .map_err(|e| format!("Failed to send audio frame: {}", e))?;

                            let finish_task_payload = serde_json::json!({
                                "header": {
                                    "action": "finish-task",
                                    "task_id": task_id,
                                    "streaming": "duplex",
                                },
                                "payload": {
                                    "input": {},
                                },
                            });
                            ws_stream
                                .send(Message::Text(finish_task_payload.to_string().into()))
                                .await
                                .map_err(|e| format!("Failed to send finish-task message: {}", e))?;
                            sent_audio = true;
                        }
                    }
                    "result-generated" => {
                        let sentence = value
                            .get("payload")
                            .and_then(|p| p.get("output"))
                            .and_then(|o| o.get("sentence"));
                        let sentence_text = sentence
                            .and_then(|s| s.get("text"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        let sentence_end = sentence
                            .and_then(|s| s.get("sentence_end"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);

                        if !sentence_text.is_empty() {
                            if sentence_end {
                                finalized_parts.push(sentence_text.to_string());
                                latest_partial.clear();
                            } else {
                                latest_partial = sentence_text.to_string();
                            }
                        }
                    }
                    "task-finished" => {
                        break;
                    }
                    "task-failed" => {
                        let message = value
                            .get("payload")
                            .and_then(|p| p.get("output"))
                            .and_then(|o| o.get("message"))
                            .and_then(|v| v.as_str())
                            .or_else(|| {
                                value
                                    .get("payload")
                                    .and_then(|p| p.get("message"))
                                    .and_then(|v| v.as_str())
                            })
                            .unwrap_or("DashScope task failed");
                        return Err(message.to_string());
                    }
                    _ => {
                        if !sent_audio {
                            ws_stream
                                .send(Message::Binary(audio_bytes.clone().into()))
                                .await
                                .map_err(|e| format!("Failed to send audio frame: {}", e))?;
                            let finish_task_payload = serde_json::json!({
                                "header": {
                                    "action": "finish-task",
                                    "task_id": task_id,
                                    "streaming": "duplex",
                                },
                                "payload": {
                                    "input": {},
                                },
                            });
                            ws_stream
                                .send(Message::Text(finish_task_payload.to_string().into()))
                                .await
                                .map_err(|e| format!("Failed to send finish-task message: {}", e))?;
                            sent_audio = true;
                        }
                    }
                }
            }
            Message::Ping(payload) => {
                ws_stream
                    .send(Message::Pong(payload))
                    .await
                    .map_err(|e| format!("Failed to reply Pong: {}", e))?;
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    let _ = ws_stream.close(None).await;

    if finalized_parts.is_empty() && !latest_partial.trim().is_empty() {
        finalized_parts.push(latest_partial.trim().to_string());
    }
    let text = finalized_parts.join(" ").trim().to_string();
    if text.is_empty() {
        return Err("DashScope transcription result is empty".into());
    }

    Ok(AiTranscriptionResponse { status: 200, text })
}

/// Binary-safe HTTP proxy for plugins (bypasses browser CORS).
#[tauri::command]
pub async fn plugin_http_request(
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body_base64: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<PluginHttpResponse, String> {
    validate_url(&url)?;

    let body = match body_base64 {
        Some(encoded) if !encoded.is_empty() => {
            let decoded = STANDARD
                .decode(encoded)
                .map_err(|e| format!("Invalid base64 request body: {}", e))?;
            if decoded.len() > MAX_RESPONSE_SIZE {
                return Err(format!(
                    "Request body too large: {} bytes (max {} bytes)",
                    decoded.len(),
                    MAX_RESPONSE_SIZE
                ));
            }
            Some(decoded)
        }
        _ => None,
    };

    tracing::debug!(
        "[plugin_http_request] {} {} (timeout: {:?}ms)",
        method,
        url,
        timeout_ms
    );

    let client = reqwest::Client::new();
    let mut builder = build_request_binary(&client, &url, &method, &headers, body)?;

    if let Some(ms) = timeout_ms {
        if ms > 0 {
            builder = builder.timeout(std::time::Duration::from_millis(ms));
        }
    }

    let response = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {}", e))?;

    let status = response.status().as_u16();
    let response_headers = response
        .headers()
        .iter()
        .map(|(key, value)| {
            (
                key.to_string(),
                value.to_str().unwrap_or_default().to_string(),
            )
        })
        .collect::<HashMap<_, _>>();

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read response body: {}", e))?;

    if bytes.len() > MAX_RESPONSE_SIZE {
        return Err(format!(
            "Response too large: {} bytes (max {} bytes)",
            bytes.len(),
            MAX_RESPONSE_SIZE
        ));
    }

    Ok(PluginHttpResponse {
        status,
        headers: response_headers,
        body_base64: STANDARD.encode(bytes),
    })
}

/// Streaming HTTP fetch for AI API calls (bypasses browser CORS).
///
/// Sends response chunks through a Tauri Channel for SSE streaming.
/// The first event is always a `Status` with the HTTP status code,
/// followed by `Data` chunks, and the command returns when the stream ends.
#[tauri::command]
pub async fn ai_fetch_stream(
    request_id: String,
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
    on_chunk: Channel<AiStreamEvent>,
    cancel_registry: State<'_, AiStreamCancelRegistry>,
) -> Result<(), String> {
    validate_url(&url)?;

    // Register a cancellation token for this request
    let token = CancellationToken::new();
    cancel_registry.insert(request_id.clone(), token.clone());

    let result = ai_fetch_stream_inner(&url, &method, &headers, body, &on_chunk, &token).await;

    // Always clean up the token entry
    cancel_registry.remove(&request_id);

    result
}

/// Inner streaming logic, separated so the cancel registry cleanup is always reached.
async fn ai_fetch_stream_inner(
    url: &str,
    method: &str,
    headers: &HashMap<String, String>,
    body: Option<String>,
    on_chunk: &Channel<AiStreamEvent>,
    token: &CancellationToken,
) -> Result<(), String> {
    let client = reqwest::Client::new();
    let builder = build_request(&client, url, method, headers, body)?;

    let response = tokio::select! {
        biased;
        _ = token.cancelled() => return Ok(()),
        result = builder.send() => {
            result.map_err(|e| format!("HTTP streaming request failed: {}", e))?
        }
    };

    let status = response.status().as_u16();

    // Send status first so frontend can check before reading data
    if on_chunk
        .send(AiStreamEvent::Status { code: status })
        .is_err()
    {
        return Ok(()); // Channel closed
    }

    if !response.status().is_success() {
        // For error responses, read the full body and send as a single Data chunk
        let error_body = tokio::select! {
            biased;
            _ = token.cancelled() => return Ok(()),
            text = response.text() => text.unwrap_or_default(),
        };
        let data = if error_body.len() > 2000 {
            format!(
                "{}... [truncated]",
                error_body.chars().take(2000).collect::<String>()
            )
        } else {
            error_body
        };
        let _ = on_chunk.send(AiStreamEvent::Data { data });
        return Ok(());
    }

    // Stream the success response body chunk by chunk
    let mut stream = response.bytes_stream();

    loop {
        tokio::select! {
            biased;
            _ = token.cancelled() => break,
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        let text = String::from_utf8_lossy(&bytes).to_string();
                        if on_chunk.send(AiStreamEvent::Data { data: text }).is_err() {
                            // Channel closed (frontend disconnected) — stop streaming
                            break;
                        }
                    }
                    Some(Err(e)) => {
                        let _ = on_chunk.send(AiStreamEvent::Error {
                            message: format!("Stream read error: {}", e),
                        });
                        break;
                    }
                    None => break, // Stream ended
                }
            }
        }
    }

    Ok(())
}

/// Cancel an in-flight AI streaming request.
#[tauri::command]
pub async fn ai_fetch_stream_cancel(
    request_id: String,
    cancel_registry: State<'_, AiStreamCancelRegistry>,
) -> Result<(), String> {
    if let Some((_, token)) = cancel_registry.remove(&request_id) {
        token.cancel();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::build_request_binary;
    use std::collections::HashMap;

    #[test]
    fn build_request_binary_accepts_webdav_methods() {
        let client = reqwest::Client::new();
        let headers = HashMap::new();

        let mkcol =
            build_request_binary(&client, "http://127.0.0.1/example", "MKCOL", &headers, None)
                .expect("MKCOL should be supported")
                .build()
                .expect("MKCOL request should build");
        assert_eq!(mkcol.method().as_str(), "MKCOL");

        let propfind = build_request_binary(
            &client,
            "http://127.0.0.1/example",
            "PROPFIND",
            &headers,
            None,
        )
        .expect("PROPFIND should be supported")
        .build()
        .expect("PROPFIND request should build");
        assert_eq!(propfind.method().as_str(), "PROPFIND");
    }
}
