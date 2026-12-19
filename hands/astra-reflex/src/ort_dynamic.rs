//! Real dynamic ONNX Runtime C API binding (`libloading` over `libonnxruntime.so.1.21.0`)
//! with verified ORT C API v21 `OrtApi` dispatch table offsets, `OrtIoBinding` execution,
//! CUDA EP (`enable_cuda_graph = "1"`) with clean CPU EP fallback, minimal ONNX opset-17
//! protobuf model builder for live tests, and Apache-2.0 detector pre/post-processing
//! contracts (`RF-DETR-Nano/Small`, `D-FINE-N`, `YOLOX-Nano`).

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::Arc;

use libloading::Library;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// API versions probed in descending order via `OrtGetApiBase()->GetApi(ver)`.
pub const ORT_API_PROBE_VERSIONS: [u32; 6] = [24, 23, 22, 21, 20, 17];

// Verified 0-based function-pointer indices in ONNX Runtime v1.21.0 `struct OrtApi`
// (`include/onnxruntime/core/session/onnxruntime_c_api.h`, 285 fields, append-only ABI).
const IDX_GET_ERROR_MESSAGE: usize = 2;
const IDX_CREATE_ENV: usize = 3;
const IDX_CREATE_SESSION: usize = 7;
const IDX_CREATE_SESSION_FROM_ARRAY: usize = 8;
const IDX_CREATE_SESSION_OPTIONS: usize = 10;
const IDX_SET_SESSION_GRAPH_OPT_LEVEL: usize = 23;
const IDX_SET_INTRA_OP_NUM_THREADS: usize = 24;
const IDX_SET_INTER_OP_NUM_THREADS: usize = 25;
const IDX_SESSION_GET_INPUT_COUNT: usize = 30;
const IDX_SESSION_GET_OUTPUT_COUNT: usize = 31;
const IDX_SESSION_GET_INPUT_NAME: usize = 36;
const IDX_SESSION_GET_OUTPUT_NAME: usize = 37;
const IDX_CREATE_TENSOR_WITH_DATA_AS_ORT_VALUE: usize = 49;
const IDX_GET_TENSOR_MUTABLE_DATA: usize = 51;
const IDX_GET_TENSOR_ELEMENT_TYPE: usize = 60;
const IDX_GET_DIMENSIONS_COUNT: usize = 61;
const IDX_GET_DIMENSIONS: usize = 62;
const IDX_GET_TENSOR_TYPE_AND_SHAPE: usize = 65;
const IDX_CREATE_CPU_MEMORY_INFO: usize = 69;
const IDX_ALLOCATOR_FREE: usize = 76;
const IDX_GET_ALLOCATOR_WITH_DEFAULT_OPTIONS: usize = 78;
const IDX_RELEASE_ENV: usize = 92;
const IDX_RELEASE_STATUS: usize = 93;
const IDX_RELEASE_MEMORY_INFO: usize = 94;
const IDX_RELEASE_SESSION: usize = 95;
const IDX_RELEASE_VALUE: usize = 96;
const IDX_RELEASE_TENSOR_TYPE_AND_SHAPE_INFO: usize = 99;
const IDX_RELEASE_SESSION_OPTIONS: usize = 100;
const IDX_GET_AVAILABLE_PROVIDERS: usize = 125;
const IDX_RELEASE_AVAILABLE_PROVIDERS: usize = 126;
const IDX_RUN_WITH_BINDING: usize = 133;
const IDX_CREATE_IO_BINDING: usize = 134;
const IDX_RELEASE_IO_BINDING: usize = 135;
const IDX_BIND_INPUT: usize = 136;
const IDX_BIND_OUTPUT: usize = 137;
const IDX_BIND_OUTPUT_TO_DEVICE: usize = 138;
const IDX_GET_BOUND_OUTPUT_VALUES: usize = 140;
const IDX_CLEAR_BOUND_INPUTS: usize = 141;
const IDX_CLEAR_BOUND_OUTPUTS: usize = 142;
const IDX_SYNCHRONIZE_BOUND_INPUTS: usize = 202;
const IDX_SYNCHRONIZE_BOUND_OUTPUTS: usize = 203;
const IDX_SESSION_OPTIONS_APPEND_EP_CUDA_V2: usize = 204;
const IDX_CREATE_CUDA_PROVIDER_OPTIONS: usize = 205;
const IDX_UPDATE_CUDA_PROVIDER_OPTIONS: usize = 206;
const IDX_RELEASE_CUDA_PROVIDER_OPTIONS: usize = 208;

// ORT C API enum constants (verified against v1.21.0 header).
const ORT_LOGGING_LEVEL_ERROR: c_int = 3;
const ORT_ENABLE_ALL: c_int = 99;
const ORT_ARENA_ALLOCATOR: c_int = 1;
const ORT_MEM_TYPE_DEFAULT: c_int = 0;
const ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT: c_int = 1;

// Opaque C structs.
#[repr(C)]
struct OrtStatus {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtEnv {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtSession {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtSessionOptions {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtRunOptions {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtValue {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtMemoryInfo {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtAllocator {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtTensorTypeAndShapeInfo {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtIoBinding {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtCUDAProviderOptionsV2 {
    _private: [u8; 0],
}

#[repr(C)]
struct OrtApiBase {
    get_api: unsafe extern "C" fn(version: u32) -> *const *const c_void,
    get_version_string: unsafe extern "C" fn() -> *const c_char,
}

type OrtGetApiBaseFn = unsafe extern "C" fn() -> *const OrtApiBase;
type AppendCudaLegacyFn = unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus;

#[derive(Debug, Error)]
pub enum OrtError {
    #[error("failed to locate or dlopen libonnxruntime shared library (tried: {tried})")]
    LibraryNotFound { tried: String },
    #[error("missing OrtGetApiBase symbol in ONNX Runtime library: {0}")]
    MissingSymbol(String),
    #[error("OrtGetApiBase returned null or none of API versions {ORT_API_PROBE_VERSIONS:?} are supported")]
    UnsupportedApiVersion,
    #[error("ONNX Runtime C API error in {op}: {message}")]
    ApiCallFailed { op: &'static str, message: String },
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
}

/// Resolved ORT C API function table extracted from `OrtApi*` at verified offsets.
#[derive(Clone, Copy)]
struct OrtVTable {
    get_error_message: unsafe extern "C" fn(*const OrtStatus) -> *const c_char,
    create_env: unsafe extern "C" fn(c_int, *const c_char, *mut *mut OrtEnv) -> *mut OrtStatus,
    create_session: unsafe extern "C" fn(
        *const OrtEnv,
        *const c_char,
        *const OrtSessionOptions,
        *mut *mut OrtSession,
    ) -> *mut OrtStatus,
    create_session_from_array: unsafe extern "C" fn(
        *const OrtEnv,
        *const c_void,
        usize,
        *const OrtSessionOptions,
        *mut *mut OrtSession,
    ) -> *mut OrtStatus,
    create_session_options: unsafe extern "C" fn(*mut *mut OrtSessionOptions) -> *mut OrtStatus,
    set_session_graph_opt_level:
        unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus,
    set_intra_op_num_threads: unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus,
    set_inter_op_num_threads: unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus,
    session_get_input_count: unsafe extern "C" fn(*const OrtSession, *mut usize) -> *mut OrtStatus,
    session_get_output_count: unsafe extern "C" fn(*const OrtSession, *mut usize) -> *mut OrtStatus,
    session_get_input_name: unsafe extern "C" fn(
        *const OrtSession,
        usize,
        *mut OrtAllocator,
        *mut *mut c_char,
    ) -> *mut OrtStatus,
    session_get_output_name: unsafe extern "C" fn(
        *const OrtSession,
        usize,
        *mut OrtAllocator,
        *mut *mut c_char,
    ) -> *mut OrtStatus,
    create_tensor_with_data: unsafe extern "C" fn(
        *const OrtMemoryInfo,
        *mut c_void,
        usize,
        *const i64,
        usize,
        c_int,
        *mut *mut OrtValue,
    ) -> *mut OrtStatus,
    get_tensor_mutable_data:
        unsafe extern "C" fn(*mut OrtValue, *mut *mut c_void) -> *mut OrtStatus,
    get_tensor_element_type:
        unsafe extern "C" fn(*const OrtTensorTypeAndShapeInfo, *mut c_int) -> *mut OrtStatus,
    get_dimensions_count:
        unsafe extern "C" fn(*const OrtTensorTypeAndShapeInfo, *mut usize) -> *mut OrtStatus,
    get_dimensions:
        unsafe extern "C" fn(*const OrtTensorTypeAndShapeInfo, *mut i64, usize) -> *mut OrtStatus,
    get_tensor_type_and_shape:
        unsafe extern "C" fn(*const OrtValue, *mut *mut OrtTensorTypeAndShapeInfo) -> *mut OrtStatus,
    create_cpu_memory_info:
        unsafe extern "C" fn(c_int, c_int, *mut *mut OrtMemoryInfo) -> *mut OrtStatus,
    allocator_free: unsafe extern "C" fn(*mut OrtAllocator, *mut c_void) -> *mut OrtStatus,
    get_allocator_with_default_options:
        unsafe extern "C" fn(*mut *mut OrtAllocator) -> *mut OrtStatus,
    release_env: unsafe extern "C" fn(*mut OrtEnv),
    release_status: unsafe extern "C" fn(*mut OrtStatus),
    release_memory_info: unsafe extern "C" fn(*mut OrtMemoryInfo),
    release_session: unsafe extern "C" fn(*mut OrtSession),
    release_value: unsafe extern "C" fn(*mut OrtValue),
    release_tensor_type_and_shape_info: unsafe extern "C" fn(*mut OrtTensorTypeAndShapeInfo),
    release_session_options: unsafe extern "C" fn(*mut OrtSessionOptions),
    get_available_providers:
        unsafe extern "C" fn(*mut *mut *mut c_char, *mut c_int) -> *mut OrtStatus,
    release_available_providers: unsafe extern "C" fn(*mut *mut c_char, c_int) -> *mut OrtStatus,
    run_with_binding: unsafe extern "C" fn(
        *mut OrtSession,
        *const OrtRunOptions,
        *const OrtIoBinding,
    ) -> *mut OrtStatus,
    create_io_binding:
        unsafe extern "C" fn(*mut OrtSession, *mut *mut OrtIoBinding) -> *mut OrtStatus,
    release_io_binding: unsafe extern "C" fn(*mut OrtIoBinding),
    bind_input:
        unsafe extern "C" fn(*mut OrtIoBinding, *const c_char, *const OrtValue) -> *mut OrtStatus,
    bind_output:
        unsafe extern "C" fn(*mut OrtIoBinding, *const c_char, *const OrtValue) -> *mut OrtStatus,
    bind_output_to_device: unsafe extern "C" fn(
        *mut OrtIoBinding,
        *const c_char,
        *const OrtMemoryInfo,
    ) -> *mut OrtStatus,
    get_bound_output_values: unsafe extern "C" fn(
        *const OrtIoBinding,
        *mut OrtAllocator,
        *mut *mut *mut OrtValue,
        *mut usize,
    ) -> *mut OrtStatus,
    clear_bound_inputs: unsafe extern "C" fn(*mut OrtIoBinding),
    clear_bound_outputs: unsafe extern "C" fn(*mut OrtIoBinding),
    synchronize_bound_inputs: unsafe extern "C" fn(*mut OrtIoBinding) -> *mut OrtStatus,
    synchronize_bound_outputs: unsafe extern "C" fn(*mut OrtIoBinding) -> *mut OrtStatus,
    append_ep_cuda_v2: unsafe extern "C" fn(
        *mut OrtSessionOptions,
        *const OrtCUDAProviderOptionsV2,
    ) -> *mut OrtStatus,
    create_cuda_provider_options:
        unsafe extern "C" fn(*mut *mut OrtCUDAProviderOptionsV2) -> *mut OrtStatus,
    update_cuda_provider_options: unsafe extern "C" fn(
        *mut OrtCUDAProviderOptionsV2,
        *const *const c_char,
        *const *const c_char,
        usize,
    ) -> *mut OrtStatus,
    release_cuda_provider_options: unsafe extern "C" fn(*mut OrtCUDAProviderOptionsV2),
}

impl OrtVTable {
    /// # Safety
    /// `table` must point to a valid `OrtApi` struct returned by `OrtGetApiBase()->GetApi(ver)`
    /// for `ver >= 17`.
    unsafe fn from_raw(table: *const *const c_void) -> Result<Self, OrtError> {
        macro_rules! load_fn {
            ($idx:expr, $ty:ty) => {{
                let ptr = unsafe { *table.add($idx) };
                if ptr.is_null() {
                    return Err(OrtError::MissingSymbol(format!("OrtApi slot {}", $idx)));
                }
                unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
            }};
        }

        Ok(Self {
            get_error_message: load_fn!(
                IDX_GET_ERROR_MESSAGE,
                unsafe extern "C" fn(*const OrtStatus) -> *const c_char
            ),
            create_env: load_fn!(
                IDX_CREATE_ENV,
                unsafe extern "C" fn(c_int, *const c_char, *mut *mut OrtEnv) -> *mut OrtStatus
            ),
            create_session: load_fn!(
                IDX_CREATE_SESSION,
                unsafe extern "C" fn(
                    *const OrtEnv,
                    *const c_char,
                    *const OrtSessionOptions,
                    *mut *mut OrtSession,
                ) -> *mut OrtStatus
            ),
            create_session_from_array: load_fn!(
                IDX_CREATE_SESSION_FROM_ARRAY,
                unsafe extern "C" fn(
                    *const OrtEnv,
                    *const c_void,
                    usize,
                    *const OrtSessionOptions,
                    *mut *mut OrtSession,
                ) -> *mut OrtStatus
            ),
            create_session_options: load_fn!(
                IDX_CREATE_SESSION_OPTIONS,
                unsafe extern "C" fn(*mut *mut OrtSessionOptions) -> *mut OrtStatus
            ),
            set_session_graph_opt_level: load_fn!(
                IDX_SET_SESSION_GRAPH_OPT_LEVEL,
                unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus
            ),
            set_intra_op_num_threads: load_fn!(
                IDX_SET_INTRA_OP_NUM_THREADS,
                unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus
            ),
            set_inter_op_num_threads: load_fn!(
                IDX_SET_INTER_OP_NUM_THREADS,
                unsafe extern "C" fn(*mut OrtSessionOptions, c_int) -> *mut OrtStatus
            ),
            session_get_input_count: load_fn!(
                IDX_SESSION_GET_INPUT_COUNT,
                unsafe extern "C" fn(*const OrtSession, *mut usize) -> *mut OrtStatus
            ),
            session_get_output_count: load_fn!(
                IDX_SESSION_GET_OUTPUT_COUNT,
                unsafe extern "C" fn(*const OrtSession, *mut usize) -> *mut OrtStatus
            ),
            session_get_input_name: load_fn!(
                IDX_SESSION_GET_INPUT_NAME,
                unsafe extern "C" fn(
                    *const OrtSession,
                    usize,
                    *mut OrtAllocator,
                    *mut *mut c_char,
                ) -> *mut OrtStatus
            ),
            session_get_output_name: load_fn!(
                IDX_SESSION_GET_OUTPUT_NAME,
                unsafe extern "C" fn(
                    *const OrtSession,
                    usize,
                    *mut OrtAllocator,
                    *mut *mut c_char,
                ) -> *mut OrtStatus
            ),
            create_tensor_with_data: load_fn!(
                IDX_CREATE_TENSOR_WITH_DATA_AS_ORT_VALUE,
                unsafe extern "C" fn(
                    *const OrtMemoryInfo,
                    *mut c_void,
                    usize,
                    *const i64,
                    usize,
                    c_int,
                    *mut *mut OrtValue,
                ) -> *mut OrtStatus
            ),
            get_tensor_mutable_data: load_fn!(
                IDX_GET_TENSOR_MUTABLE_DATA,
                unsafe extern "C" fn(*mut OrtValue, *mut *mut c_void) -> *mut OrtStatus
            ),
            get_tensor_element_type: load_fn!(
                IDX_GET_TENSOR_ELEMENT_TYPE,
                unsafe extern "C" fn(*const OrtTensorTypeAndShapeInfo, *mut c_int) -> *mut OrtStatus
            ),
            get_dimensions_count: load_fn!(
                IDX_GET_DIMENSIONS_COUNT,
                unsafe extern "C" fn(*const OrtTensorTypeAndShapeInfo, *mut usize) -> *mut OrtStatus
            ),
            get_dimensions: load_fn!(
                IDX_GET_DIMENSIONS,
                unsafe extern "C" fn(
                    *const OrtTensorTypeAndShapeInfo,
                    *mut i64,
                    usize,
                ) -> *mut OrtStatus
            ),
            get_tensor_type_and_shape: load_fn!(
                IDX_GET_TENSOR_TYPE_AND_SHAPE,
                unsafe extern "C" fn(
                    *const OrtValue,
                    *mut *mut OrtTensorTypeAndShapeInfo,
                ) -> *mut OrtStatus
            ),
            create_cpu_memory_info: load_fn!(
                IDX_CREATE_CPU_MEMORY_INFO,
                unsafe extern "C" fn(c_int, c_int, *mut *mut OrtMemoryInfo) -> *mut OrtStatus
            ),
            allocator_free: load_fn!(
                IDX_ALLOCATOR_FREE,
                unsafe extern "C" fn(*mut OrtAllocator, *mut c_void) -> *mut OrtStatus
            ),
            get_allocator_with_default_options: load_fn!(
                IDX_GET_ALLOCATOR_WITH_DEFAULT_OPTIONS,
                unsafe extern "C" fn(*mut *mut OrtAllocator) -> *mut OrtStatus
            ),
            release_env: load_fn!(IDX_RELEASE_ENV, unsafe extern "C" fn(*mut OrtEnv)),
            release_status: load_fn!(IDX_RELEASE_STATUS, unsafe extern "C" fn(*mut OrtStatus)),
            release_memory_info: load_fn!(
                IDX_RELEASE_MEMORY_INFO,
                unsafe extern "C" fn(*mut OrtMemoryInfo)
            ),
            release_session: load_fn!(IDX_RELEASE_SESSION, unsafe extern "C" fn(*mut OrtSession)),
            release_value: load_fn!(IDX_RELEASE_VALUE, unsafe extern "C" fn(*mut OrtValue)),
            release_tensor_type_and_shape_info: load_fn!(
                IDX_RELEASE_TENSOR_TYPE_AND_SHAPE_INFO,
                unsafe extern "C" fn(*mut OrtTensorTypeAndShapeInfo)
            ),
            release_session_options: load_fn!(
                IDX_RELEASE_SESSION_OPTIONS,
                unsafe extern "C" fn(*mut OrtSessionOptions)
            ),
            get_available_providers: load_fn!(
                IDX_GET_AVAILABLE_PROVIDERS,
                unsafe extern "C" fn(*mut *mut *mut c_char, *mut c_int) -> *mut OrtStatus
            ),
            release_available_providers: load_fn!(
                IDX_RELEASE_AVAILABLE_PROVIDERS,
                unsafe extern "C" fn(*mut *mut c_char, c_int) -> *mut OrtStatus
            ),
            run_with_binding: load_fn!(
                IDX_RUN_WITH_BINDING,
                unsafe extern "C" fn(
                    *mut OrtSession,
                    *const OrtRunOptions,
                    *const OrtIoBinding,
                ) -> *mut OrtStatus
            ),
            create_io_binding: load_fn!(
                IDX_CREATE_IO_BINDING,
                unsafe extern "C" fn(*mut OrtSession, *mut *mut OrtIoBinding) -> *mut OrtStatus
            ),
            release_io_binding: load_fn!(
                IDX_RELEASE_IO_BINDING,
                unsafe extern "C" fn(*mut OrtIoBinding)
            ),
            bind_input: load_fn!(
                IDX_BIND_INPUT,
                unsafe extern "C" fn(
                    *mut OrtIoBinding,
                    *const c_char,
                    *const OrtValue,
                ) -> *mut OrtStatus
            ),
            bind_output: load_fn!(
                IDX_BIND_OUTPUT,
                unsafe extern "C" fn(
                    *mut OrtIoBinding,
                    *const c_char,
                    *const OrtValue,
                ) -> *mut OrtStatus
            ),
            bind_output_to_device: load_fn!(
                IDX_BIND_OUTPUT_TO_DEVICE,
                unsafe extern "C" fn(
                    *mut OrtIoBinding,
                    *const c_char,
                    *const OrtMemoryInfo,
                ) -> *mut OrtStatus
            ),
            get_bound_output_values: load_fn!(
                IDX_GET_BOUND_OUTPUT_VALUES,
                unsafe extern "C" fn(
                    *const OrtIoBinding,
                    *mut OrtAllocator,
                    *mut *mut *mut OrtValue,
                    *mut usize,
                ) -> *mut OrtStatus
            ),
            clear_bound_inputs: load_fn!(
                IDX_CLEAR_BOUND_INPUTS,
                unsafe extern "C" fn(*mut OrtIoBinding)
            ),
            clear_bound_outputs: load_fn!(
                IDX_CLEAR_BOUND_OUTPUTS,
                unsafe extern "C" fn(*mut OrtIoBinding)
            ),
            synchronize_bound_inputs: load_fn!(
                IDX_SYNCHRONIZE_BOUND_INPUTS,
                unsafe extern "C" fn(*mut OrtIoBinding) -> *mut OrtStatus
            ),
            synchronize_bound_outputs: load_fn!(
                IDX_SYNCHRONIZE_BOUND_OUTPUTS,
                unsafe extern "C" fn(*mut OrtIoBinding) -> *mut OrtStatus
            ),
            append_ep_cuda_v2: load_fn!(
                IDX_SESSION_OPTIONS_APPEND_EP_CUDA_V2,
                unsafe extern "C" fn(
                    *mut OrtSessionOptions,
                    *const OrtCUDAProviderOptionsV2,
                ) -> *mut OrtStatus
            ),
            create_cuda_provider_options: load_fn!(
                IDX_CREATE_CUDA_PROVIDER_OPTIONS,
                unsafe extern "C" fn(*mut *mut OrtCUDAProviderOptionsV2) -> *mut OrtStatus
            ),
            update_cuda_provider_options: load_fn!(
                IDX_UPDATE_CUDA_PROVIDER_OPTIONS,
                unsafe extern "C" fn(
                    *mut OrtCUDAProviderOptionsV2,
                    *const *const c_char,
                    *const *const c_char,
                    usize,
                ) -> *mut OrtStatus
            ),
            release_cuda_provider_options: load_fn!(
                IDX_RELEASE_CUDA_PROVIDER_OPTIONS,
                unsafe extern "C" fn(*mut OrtCUDAProviderOptionsV2)
            ),
        })
    }

    #[inline]
    unsafe fn check(&self, op: &'static str, status: *mut OrtStatus) -> Result<(), OrtError> {
        if status.is_null() {
            return Ok(());
        }
        let msg_ptr = unsafe { (self.get_error_message)(status) };
        let message = if msg_ptr.is_null() {
            "unknown ORT error".to_string()
        } else {
            unsafe { CStr::from_ptr(msg_ptr) }
                .to_string_lossy()
                .into_owned()
        };
        unsafe { (self.release_status)(status) };
        Err(OrtError::ApiCallFailed { op, message })
    }
}

/// Runtime health metadata returned by `OrtRuntime::health()`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrtHealthInfo {
    pub loaded: bool,
    pub dylib_path: Option<String>,
    pub ort_version: Option<String>,
    pub api_version: Option<u32>,
    pub available_providers: Vec<String>,
    pub cuda_ep_available: bool,
    pub error: Option<String>,
}

/// Output tensor returned from `OrtSession::run_f32_io_binding`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrtOutputTensor {
    pub name: String,
    pub shape: Vec<i64>,
    pub data: Vec<f32>,
}

/// Dynamically loaded ONNX Runtime library + shared `OrtEnv`.
pub struct OrtRuntime {
    lib: Library,
    vtable: OrtVTable,
    env: *mut OrtEnv,
    cpu_mem_info: *mut OrtMemoryInfo,
    dylib_path: PathBuf,
    ort_version: String,
    api_version: u32,
    available_providers: Vec<String>,
}

// SAFETY: `OrtEnv` and `OrtMemoryInfo` are documented thread-safe for concurrent session
// creation and inference in ONNX Runtime C API; `Library` stays alive for the runtime lifetime.
unsafe impl Send for OrtRuntime {}
unsafe impl Sync for OrtRuntime {}

impl Drop for OrtRuntime {
    fn drop(&mut self) {
        if !self.cpu_mem_info.is_null() {
            // SAFETY: Valid `OrtMemoryInfo` created by `CreateCpuMemoryInfo`.
            unsafe { (self.vtable.release_memory_info)(self.cpu_mem_info) };
            self.cpu_mem_info = ptr::null_mut();
        }
        if !self.env.is_null() {
            // SAFETY: Valid `OrtEnv` created by `CreateEnv`.
            unsafe { (self.vtable.release_env)(self.env) };
            self.env = ptr::null_mut();
        }
    }
}

/// Resolves candidate paths for `libonnxruntime.so.1.21.0` without embedding user home paths.
pub fn resolve_ort_dylib_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(env_path) = std::env::var("ORT_DYLIB_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            out.push(PathBuf::from(trimmed));
        }
    }

    let rel_suffixes: &[&str] = &[
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so.1.21.0",
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so.1",
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        "app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so.1.21.0",
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/linux/arm64/libonnxruntime.so.1.21.0",
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/linux/arm64/libonnxruntime.so.1",
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        "app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/linux/arm64/libonnxruntime.so.1.21.0",
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.1.21.0.dylib",
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        "app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.1.21.0.dylib",
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/darwin/x64/libonnxruntime.1.21.0.dylib",
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        "app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/darwin/x64/libonnxruntime.1.21.0.dylib",
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll",
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        "app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll",
        #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
        "node_modules/onnxruntime-node/bin/napi-v3/win32/arm64/onnxruntime.dll",
        #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
        "app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/arm64/onnxruntime.dll",
    ];

    // Relative to current working directory (including `../../node_modules/...` when inside `hands/astra-reflex`).
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(4) {
            for rel in rel_suffixes {
                out.push(ancestor.join(rel));
            }
        }
    }

    // Relative to executable location (handles `hands/astra-reflex/target/release/astra-reflex`).
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(6) {
            for rel in rel_suffixes {
                out.push(ancestor.join(rel));
            }
        }
    }

    // Standard dynamic loader names as final fallback.
    #[cfg(target_os = "linux")]
    {
        out.push(PathBuf::from("libonnxruntime.so.1.21.0"));
        out.push(PathBuf::from("libonnxruntime.so.1"));
        out.push(PathBuf::from("libonnxruntime.so"));
    }
    #[cfg(target_os = "macos")]
    {
        out.push(PathBuf::from("libonnxruntime.1.21.0.dylib"));
        out.push(PathBuf::from("libonnxruntime.dylib"));
    }
    #[cfg(target_os = "windows")]
    {
        out.push(PathBuf::from("onnxruntime.dll"));
    }

    // Deduplicate while preserving order.
    let mut dedup = Vec::with_capacity(out.len());
    for p in out {
        if !dedup.contains(&p) {
            dedup.push(p);
        }
    }
    dedup
}

impl OrtRuntime {
    /// Dynamically loads `libonnxruntime` from `ORT_DYLIB_PATH` or standard workspace fallbacks.
    pub fn load_default() -> Result<Arc<Self>, OrtError> {
        let candidates = resolve_ort_dylib_candidates();
        let mut tried = Vec::new();

        for path in &candidates {
            let is_bare_soname = path.components().count() == 1;
            if !is_bare_soname && !path.exists() {
                continue;
            }
            tried.push(path.display().to_string());
            if let Ok(rt) = Self::load_from_path(path) {
                return Ok(rt);
            }
        }

        Err(OrtError::LibraryNotFound {
            tried: if tried.is_empty() {
                candidates
                    .iter()
                    .take(4)
                    .map(|p| p.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            } else {
                tried.join(", ")
            },
        })
    }

    /// Dynamically loads `libonnxruntime` from an explicit shared library path.
    pub fn load_from_path(path: &Path) -> Result<Arc<Self>, OrtError> {
        // SAFETY: Opening ONNX Runtime C shared library via `dlopen`.
        let lib = unsafe { Library::new(path) }.map_err(|_| OrtError::LibraryNotFound {
            tried: path.display().to_string(),
        })?;

        // SAFETY: `OrtGetApiBase` is the canonical exported C entrypoint of `libonnxruntime`.
        let get_api_base: OrtGetApiBaseFn = unsafe {
            *lib.get::<OrtGetApiBaseFn>(b"OrtGetApiBase\0")
                .map_err(|e| OrtError::MissingSymbol(e.to_string()))?
        };
        let base_ptr = unsafe { get_api_base() };
        if base_ptr.is_null() {
            return Err(OrtError::UnsupportedApiVersion);
        }
        let base = unsafe { &*base_ptr };

        let version_ptr = unsafe { (base.get_version_string)() };
        let ort_version = if version_ptr.is_null() {
            "unknown".to_string()
        } else {
            unsafe { CStr::from_ptr(version_ptr) }
                .to_string_lossy()
                .into_owned()
        };

        let mut negotiated: Option<(u32, *const *const c_void)> = None;
        for ver in ORT_API_PROBE_VERSIONS {
            let api_ptr = unsafe { (base.get_api)(ver) };
            if !api_ptr.is_null() {
                negotiated = Some((ver, api_ptr));
                break;
            }
        }
        let (api_version, api_table) = negotiated.ok_or(OrtError::UnsupportedApiVersion)?;
        let vtable = unsafe { OrtVTable::from_raw(api_table)? };

        let log_id = CString::new("astra-reflex").expect("static cstr");
        let mut env: *mut OrtEnv = ptr::null_mut();
        unsafe {
            vtable.check(
                "CreateEnv",
                (vtable.create_env)(ORT_LOGGING_LEVEL_ERROR, log_id.as_ptr(), &mut env),
            )?;
        }

        let mut cpu_mem_info: *mut OrtMemoryInfo = ptr::null_mut();
        let mem_res = unsafe {
            vtable.check(
                "CreateCpuMemoryInfo",
                (vtable.create_cpu_memory_info)(
                    ORT_ARENA_ALLOCATOR,
                    ORT_MEM_TYPE_DEFAULT,
                    &mut cpu_mem_info,
                ),
            )
        };
        if let Err(err) = mem_res {
            unsafe { (vtable.release_env)(env) };
            return Err(err);
        }

        let available_providers = Self::query_providers(&vtable).unwrap_or_default();

        Ok(Arc::new(Self {
            lib,
            vtable,
            env,
            cpu_mem_info,
            dylib_path: path.to_path_buf(),
            ort_version,
            api_version,
            available_providers,
        }))
    }

    fn query_providers(vtable: &OrtVTable) -> Result<Vec<String>, OrtError> {
        let mut ptrs: *mut *mut c_char = ptr::null_mut();
        let mut len: c_int = 0;
        unsafe {
            vtable.check(
                "GetAvailableProviders",
                (vtable.get_available_providers)(&mut ptrs, &mut len),
            )?;
        }
        let mut out = Vec::new();
        if !ptrs.is_null() && len > 0 {
            for i in 0..(len as usize) {
                let s_ptr = unsafe { *ptrs.add(i) };
                if !s_ptr.is_null() {
                    out.push(unsafe { CStr::from_ptr(s_ptr) }.to_string_lossy().into_owned());
                }
            }
            let _ = unsafe { (vtable.release_available_providers)(ptrs, len) };
        }
        Ok(out)
    }

    pub fn dylib_path(&self) -> &Path {
        &self.dylib_path
    }

    pub fn ort_version(&self) -> &str {
        &self.ort_version
    }

    pub fn api_version(&self) -> u32 {
        self.api_version
    }

    pub fn available_providers(&self) -> &[String] {
        &self.available_providers
    }

    pub fn cuda_ep_available(&self) -> bool {
        self.available_providers
            .iter()
            .any(|p| p == "CUDAExecutionProvider")
    }

    pub fn health(&self) -> OrtHealthInfo {
        OrtHealthInfo {
            loaded: true,
            dylib_path: Some(self.dylib_path.display().to_string()),
            ort_version: Some(self.ort_version.clone()),
            api_version: Some(self.api_version),
            available_providers: self.available_providers.clone(),
            cuda_ep_available: self.cuda_ep_available(),
            error: None,
        }
    }

    /// Probes default ORT loading and always returns a structured `OrtHealthInfo`.
    pub fn probe_health() -> OrtHealthInfo {
        match Self::load_default() {
            Ok(rt) => rt.health(),
            Err(err) => OrtHealthInfo {
                loaded: false,
                dylib_path: None,
                ort_version: None,
                api_version: None,
                available_providers: Vec::new(),
                cuda_ep_available: false,
                error: Some(err.to_string()),
            },
        }
    }

    fn build_session_options(
        &self,
        prefer_cuda: bool,
        intra_threads: i32,
    ) -> Result<(*mut OrtSessionOptions, String, bool, Option<String>), OrtError> {
        let mut opts: *mut OrtSessionOptions = ptr::null_mut();
        unsafe {
            self.vtable.check(
                "CreateSessionOptions",
                (self.vtable.create_session_options)(&mut opts),
            )?;
            let _ = (self.vtable.set_session_graph_opt_level)(opts, ORT_ENABLE_ALL);
            let _ = (self.vtable.set_intra_op_num_threads)(opts, intra_threads.max(1));
            let _ = (self.vtable.set_inter_op_num_threads)(opts, 1);
        }

        let mut ep_used = "CPUExecutionProvider".to_string();
        let mut cuda_graph_enabled = false;
        let mut cuda_fallback_note = None;

        if prefer_cuda && self.cuda_ep_available() {
            match unsafe { self.try_append_cuda_ep(opts) } {
                Ok(graph_on) => {
                    ep_used = "CUDAExecutionProvider".to_string();
                    cuda_graph_enabled = graph_on;
                }
                Err(reason) => {
                    cuda_fallback_note = Some(reason);
                }
            }
        } else if prefer_cuda {
            cuda_fallback_note =
                Some("CUDAExecutionProvider not present in GetAvailableProviders; using CPUExecutionProvider".to_string());
        }

        Ok((opts, ep_used, cuda_graph_enabled, cuda_fallback_note))
    }

    /// Configures `OrtCUDAProviderOptionsV2` with `enable_cuda_graph = "1"`, falling back to
    /// legacy `OrtSessionOptionsAppendExecutionProvider_CUDA` if needed.
    unsafe fn try_append_cuda_ep(&self, opts: *mut OrtSessionOptions) -> Result<bool, String> {
        let mut cuda_opts: *mut OrtCUDAProviderOptionsV2 = ptr::null_mut();
        if let Err(e) = unsafe {
            self.vtable.check(
                "CreateCUDAProviderOptions",
                (self.vtable.create_cuda_provider_options)(&mut cuda_opts),
            )
        } {
            return unsafe { self.try_append_cuda_legacy(opts, e.to_string()) };
        }

        let k_dev = CString::new("device_id").expect("cstr");
        let v_dev = CString::new("0").expect("cstr");
        let k_graph = CString::new("enable_cuda_graph").expect("cstr");
        let v_graph = CString::new("1").expect("cstr");
        let keys = [k_dev.as_ptr(), k_graph.as_ptr()];
        let vals = [v_dev.as_ptr(), v_graph.as_ptr()];

        let upd = unsafe {
            self.vtable.check(
                "UpdateCUDAProviderOptions",
                (self.vtable.update_cuda_provider_options)(
                    cuda_opts,
                    keys.as_ptr(),
                    vals.as_ptr(),
                    keys.len(),
                ),
            )
        };
        if let Err(e) = upd {
            unsafe { (self.vtable.release_cuda_provider_options)(cuda_opts) };
            return unsafe { self.try_append_cuda_legacy(opts, e.to_string()) };
        }

        let app = unsafe {
            self.vtable.check(
                "SessionOptionsAppendExecutionProvider_CUDA_V2",
                (self.vtable.append_ep_cuda_v2)(opts, cuda_opts),
            )
        };
        unsafe { (self.vtable.release_cuda_provider_options)(cuda_opts) };

        match app {
            Ok(()) => Ok(true),
            Err(e) => unsafe { self.try_append_cuda_legacy(opts, e.to_string()) },
        }
    }

    unsafe fn try_append_cuda_legacy(
        &self,
        opts: *mut OrtSessionOptions,
        v2_err: String,
    ) -> Result<bool, String> {
        let sym = unsafe {
            self.lib
                .get::<AppendCudaLegacyFn>(b"OrtSessionOptionsAppendExecutionProvider_CUDA\0")
        };
        let Ok(append_cuda) = sym else {
            return Err(v2_err);
        };
        let res = unsafe {
            self.vtable.check(
                "OrtSessionOptionsAppendExecutionProvider_CUDA",
                append_cuda(opts, 0),
            )
        };
        match res {
            Ok(()) => Ok(false),
            Err(e) => Err(format!("CUDA V2 failed ({v2_err}); legacy CUDA failed ({e})")),
        }
    }

    /// Creates a live `OrtSession` from an in-memory ONNX protobuf byte buffer.
    pub fn create_session_from_bytes(
        self: &Arc<Self>,
        model_bytes: &[u8],
        prefer_cuda: bool,
        intra_threads: i32,
    ) -> Result<OrtSessionHandle, OrtError> {
        if model_bytes.is_empty() {
            return Err(OrtError::InvalidArgument(
                "ONNX model bytes cannot be empty".to_string(),
            ));
        }
        let (opts, ep_used, cuda_graph_enabled, cuda_fallback_note) =
            self.build_session_options(prefer_cuda, intra_threads)?;
        let mut session: *mut OrtSession = ptr::null_mut();
        let create_res = unsafe {
            self.vtable.check(
                "CreateSessionFromArray",
                (self.vtable.create_session_from_array)(
                    self.env,
                    model_bytes.as_ptr().cast::<c_void>(),
                    model_bytes.len(),
                    opts,
                    &mut session,
                ),
            )
        };
        unsafe { (self.vtable.release_session_options)(opts) };
        create_res?;

        OrtSessionHandle::from_raw(
            Arc::clone(self),
            session,
            ep_used,
            cuda_graph_enabled,
            cuda_fallback_note,
        )
    }

    /// Creates a live `OrtSession` from an ONNX model file on disk.
    pub fn create_session_from_file(
        self: &Arc<Self>,
        model_path: &Path,
        prefer_cuda: bool,
        intra_threads: i32,
    ) -> Result<OrtSessionHandle, OrtError> {
        let c_path = CString::new(model_path.to_string_lossy().as_bytes())
            .map_err(|_| OrtError::InvalidArgument("model path contains NUL byte".to_string()))?;
        let (opts, ep_used, cuda_graph_enabled, cuda_fallback_note) =
            self.build_session_options(prefer_cuda, intra_threads)?;
        let mut session: *mut OrtSession = ptr::null_mut();
        let create_res = unsafe {
            self.vtable.check(
                "CreateSession",
                (self.vtable.create_session)(self.env, c_path.as_ptr(), opts, &mut session),
            )
        };
        unsafe { (self.vtable.release_session_options)(opts) };
        create_res?;

        OrtSessionHandle::from_raw(
            Arc::clone(self),
            session,
            ep_used,
            cuda_graph_enabled,
            cuda_fallback_note,
        )
    }
}

/// Owned ONNX Runtime session with `OrtIoBinding` execution helpers.
pub struct OrtSessionHandle {
    runtime: Arc<OrtRuntime>,
    session: *mut OrtSession,
    input_names: Vec<String>,
    output_names: Vec<String>,
    execution_provider: String,
    cuda_graph_enabled: bool,
    cuda_fallback_note: Option<String>,
}

// SAFETY: `OrtSessionHandle` synchronizes binding creation per call and keeps `OrtRuntime` alive.
unsafe impl Send for OrtSessionHandle {}
unsafe impl Sync for OrtSessionHandle {}

impl Drop for OrtSessionHandle {
    fn drop(&mut self) {
        if !self.session.is_null() {
            unsafe { (self.runtime.vtable.release_session)(self.session) };
            self.session = ptr::null_mut();
        }
    }
}

impl OrtSessionHandle {
    fn from_raw(
        runtime: Arc<OrtRuntime>,
        session: *mut OrtSession,
        execution_provider: String,
        cuda_graph_enabled: bool,
        cuda_fallback_note: Option<String>,
    ) -> Result<Self, OrtError> {
        let vt = runtime.vtable;
        let mut alloc: *mut OrtAllocator = ptr::null_mut();
        unsafe {
            vt.check(
                "GetAllocatorWithDefaultOptions",
                (vt.get_allocator_with_default_options)(&mut alloc),
            )?;
        }

        let mut in_count = 0usize;
        let mut out_count = 0usize;
        unsafe {
            vt.check(
                "SessionGetInputCount",
                (vt.session_get_input_count)(session, &mut in_count),
            )?;
            vt.check(
                "SessionGetOutputCount",
                (vt.session_get_output_count)(session, &mut out_count),
            )?;
        }

        let mut input_names = Vec::with_capacity(in_count);
        for i in 0..in_count {
            let mut name_ptr: *mut c_char = ptr::null_mut();
            unsafe {
                vt.check(
                    "SessionGetInputName",
                    (vt.session_get_input_name)(session, i, alloc, &mut name_ptr),
                )?;
                let name = CStr::from_ptr(name_ptr).to_string_lossy().into_owned();
                let _ = (vt.allocator_free)(alloc, name_ptr.cast::<c_void>());
                input_names.push(name);
            }
        }

        let mut output_names = Vec::with_capacity(out_count);
        for i in 0..out_count {
            let mut name_ptr: *mut c_char = ptr::null_mut();
            unsafe {
                vt.check(
                    "SessionGetOutputName",
                    (vt.session_get_output_name)(session, i, alloc, &mut name_ptr),
                )?;
                let name = CStr::from_ptr(name_ptr).to_string_lossy().into_owned();
                let _ = (vt.allocator_free)(alloc, name_ptr.cast::<c_void>());
                output_names.push(name);
            }
        }

        Ok(Self {
            runtime,
            session,
            input_names,
            output_names,
            execution_provider,
            cuda_graph_enabled,
            cuda_fallback_note,
        })
    }

    pub fn input_names(&self) -> &[String] {
        &self.input_names
    }

    pub fn output_names(&self) -> &[String] {
        &self.output_names
    }

    pub fn execution_provider(&self) -> &str {
        &self.execution_provider
    }

    pub fn cuda_graph_enabled(&self) -> bool {
        self.cuda_graph_enabled
    }

    pub fn cuda_fallback_note(&self) -> Option<&str> {
        self.cuda_fallback_note.as_deref()
    }

    /// Executes inference via `OrtIoBinding` (`CreateIoBinding` -> `BindInput` -> `BindOutputToDevice`
    /// -> `SynchronizeBoundInputs` -> `RunWithBinding` -> `SynchronizeBoundOutputs` -> `GetBoundOutputValues`).
    pub fn run_f32_io_binding(
        &self,
        inputs: &[(&str, &[i64], &[f32])],
        output_names: &[&str],
    ) -> Result<Vec<OrtOutputTensor>, OrtError> {
        self.run_f32_io_binding_impl(inputs, output_names, None)
    }

    /// Executes inference using explicit preallocated `BindOutput` buffers + `RunWithBinding` + `GetBoundOutputValues`.
    pub fn run_f32_preallocated_io_binding(
        &self,
        inputs: &[(&str, &[i64], &[f32])],
        preallocated_outputs: &[(&str, &[i64], usize)],
    ) -> Result<Vec<OrtOutputTensor>, OrtError> {
        let names: Vec<&str> = preallocated_outputs.iter().map(|(n, _, _)| *n).collect();
        self.run_f32_io_binding_impl(inputs, &names, Some(preallocated_outputs))
    }

    fn run_f32_io_binding_impl(
        &self,
        inputs: &[(&str, &[i64], &[f32])],
        output_names: &[&str],
        prealloc_specs: Option<&[(&str, &[i64], usize)]>,
    ) -> Result<Vec<OrtOutputTensor>, OrtError> {
        let vt = self.runtime.vtable;

        let mut binding: *mut OrtIoBinding = ptr::null_mut();
        unsafe {
            vt.check(
                "CreateIoBinding",
                (vt.create_io_binding)(self.session, &mut binding),
            )?;
        }

        // Guard to guarantee cleanup of `OrtIoBinding` and temporary `OrtValue`s on any exit path.
        struct BindingCleanup {
            vt: OrtVTable,
            binding: *mut OrtIoBinding,
            input_values: Vec<*mut OrtValue>,
            prealloc_values: Vec<*mut OrtValue>,
        }
        impl Drop for BindingCleanup {
            fn drop(&mut self) {
                if !self.binding.is_null() {
                    unsafe {
                        (self.vt.clear_bound_inputs)(self.binding);
                        (self.vt.clear_bound_outputs)(self.binding);
                        (self.vt.release_io_binding)(self.binding);
                    }
                }
                for v in &self.prealloc_values {
                    if !v.is_null() {
                        unsafe { (self.vt.release_value)(*v) };
                    }
                }
                for v in &self.input_values {
                    if !v.is_null() {
                        unsafe { (self.vt.release_value)(*v) };
                    }
                }
            }
        }

        let mut cleanup = BindingCleanup {
            vt,
            binding,
            input_values: Vec::with_capacity(inputs.len()),
            prealloc_values: Vec::new(),
        };
        let mut owned_input_buffers: Vec<Vec<f32>> = Vec::with_capacity(inputs.len());
        let mut owned_output_buffers: Vec<Vec<f32>> = Vec::new();

        for (name, shape, data) in inputs {
            let expected_elems = shape_element_count(shape)?;
            if data.len() != expected_elems {
                return Err(OrtError::InvalidArgument(format!(
                    "input '{name}' length {} does not match shape {shape:?} ({expected_elems} elems)",
                    data.len()
                )));
            }
            owned_input_buffers.push(data.to_vec());
            let buf = owned_input_buffers.last_mut().expect("pushed buffer");

            let mut val: *mut OrtValue = ptr::null_mut();
            unsafe {
                vt.check(
                    "CreateTensorWithDataAsOrtValue",
                    (vt.create_tensor_with_data)(
                        self.runtime.cpu_mem_info,
                        buf.as_mut_ptr().cast::<c_void>(),
                        std::mem::size_of_val(buf.as_slice()),
                        shape.as_ptr(),
                        shape.len(),
                        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
                        &mut val,
                    ),
                )?;
            }
            cleanup.input_values.push(val);

            let c_name = CString::new(*name)
                .map_err(|_| OrtError::InvalidArgument(format!("invalid input name: {name}")))?;
            unsafe {
                vt.check(
                    "BindInput",
                    (vt.bind_input)(binding, c_name.as_ptr(), val),
                )?;
            }
        }

        if let Some(specs) = prealloc_specs {
            for (name, shape, elems) in specs {
                let expected_elems = shape_element_count(shape)?;
                if *elems != expected_elems {
                    return Err(OrtError::InvalidArgument(format!(
                        "output '{name}' prealloc len {elems} != shape {shape:?} ({expected_elems})"
                    )));
                }
                owned_output_buffers.push(vec![0.0f32; *elems]);
                let buf = owned_output_buffers.last_mut().expect("pushed output buf");
                let mut val: *mut OrtValue = ptr::null_mut();
                unsafe {
                    vt.check(
                        "CreateTensorWithDataAsOrtValue",
                        (vt.create_tensor_with_data)(
                            self.runtime.cpu_mem_info,
                            buf.as_mut_ptr().cast::<c_void>(),
                            std::mem::size_of_val(buf.as_slice()),
                            shape.as_ptr(),
                            shape.len(),
                            ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
                            &mut val,
                        ),
                    )?;
                }
                cleanup.prealloc_values.push(val);
                let c_name = CString::new(*name).map_err(|_| {
                    OrtError::InvalidArgument(format!("invalid output name: {name}"))
                })?;
                unsafe {
                    vt.check(
                        "BindOutput",
                        (vt.bind_output)(binding, c_name.as_ptr(), val),
                    )?;
                }
            }
        } else {
            for name in output_names {
                let c_name = CString::new(*name).map_err(|_| {
                    OrtError::InvalidArgument(format!("invalid output name: {name}"))
                })?;
                unsafe {
                    vt.check(
                        "BindOutputToDevice",
                        (vt.bind_output_to_device)(
                            binding,
                            c_name.as_ptr(),
                            self.runtime.cpu_mem_info,
                        ),
                    )?;
                }
            }
        }

        unsafe {
            vt.check(
                "SynchronizeBoundInputs",
                (vt.synchronize_bound_inputs)(binding),
            )?;
            vt.check(
                "RunWithBinding",
                (vt.run_with_binding)(self.session, ptr::null(), binding),
            )?;
            vt.check(
                "SynchronizeBoundOutputs",
                (vt.synchronize_bound_outputs)(binding),
            )?;
        }

        let mut alloc: *mut OrtAllocator = ptr::null_mut();
        let mut bound_values: *mut *mut OrtValue = ptr::null_mut();
        let mut bound_count: usize = 0;
        unsafe {
            vt.check(
                "GetAllocatorWithDefaultOptions",
                (vt.get_allocator_with_default_options)(&mut alloc),
            )?;
            vt.check(
                "GetBoundOutputValues",
                (vt.get_bound_output_values)(binding, alloc, &mut bound_values, &mut bound_count),
            )?;
        }

        let mut results = Vec::with_capacity(bound_count);
        let mut read_err: Option<OrtError> = None;

        for idx in 0..bound_count {
            let val = unsafe { *bound_values.add(idx) };
            if read_err.is_none() {
                match unsafe { read_f32_ort_value(&vt, val) } {
                    Ok((shape, data)) => {
                        let name = output_names
                            .get(idx)
                            .copied()
                            .unwrap_or("output")
                            .to_string();
                        results.push(OrtOutputTensor { name, shape, data });
                    }
                    Err(e) => {
                        read_err = Some(e);
                    }
                }
            }
            if !val.is_null() {
                unsafe { (vt.release_value)(val) };
            }
        }

        if !bound_values.is_null() {
            let _ = unsafe { (vt.allocator_free)(alloc, bound_values.cast::<c_void>()) };
        }

        // Keep backing Vecs alive strictly until cleanup drops bound OrtValues.
        drop(cleanup);
        drop(owned_output_buffers);
        drop(owned_input_buffers);

        if let Some(err) = read_err {
            return Err(err);
        }
        Ok(results)
    }
}

unsafe fn read_f32_ort_value(
    vt: &OrtVTable,
    val: *mut OrtValue,
) -> Result<(Vec<i64>, Vec<f32>), OrtError> {
    if val.is_null() {
        return Err(OrtError::InvalidArgument(
            "bound output OrtValue was null".to_string(),
        ));
    }
    let mut info: *mut OrtTensorTypeAndShapeInfo = ptr::null_mut();
    unsafe {
        vt.check(
            "GetTensorTypeAndShape",
            (vt.get_tensor_type_and_shape)(val, &mut info),
        )?;
    }
    let res = (|| {
        let mut elem_type: c_int = 0;
        let mut dim_count: usize = 0;
        unsafe {
            vt.check(
                "GetTensorElementType",
                (vt.get_tensor_element_type)(info, &mut elem_type),
            )?;
            vt.check(
                "GetDimensionsCount",
                (vt.get_dimensions_count)(info, &mut dim_count),
            )?;
        }
        if elem_type != ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT {
            return Err(OrtError::InvalidArgument(format!(
                "expected FLOAT32 output tensor (1), got ONNX elem_type={elem_type}"
            )));
        }
        let mut dims = vec![0i64; dim_count];
        if dim_count > 0 {
            unsafe {
                vt.check(
                    "GetDimensions",
                    (vt.get_dimensions)(info, dims.as_mut_ptr(), dim_count),
                )?;
            }
        }
        let total = shape_element_count(&dims)?;
        let mut data_ptr: *mut c_void = ptr::null_mut();
        unsafe {
            vt.check(
                "GetTensorMutableData",
                (vt.get_tensor_mutable_data)(val, &mut data_ptr),
            )?;
        }
        let slice = if total == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(data_ptr.cast::<f32>(), total) }
        };
        Ok((dims, slice.to_vec()))
    })();
    unsafe { (vt.release_tensor_type_and_shape_info)(info) };
    res
}

fn shape_element_count(shape: &[i64]) -> Result<usize, OrtError> {
    let mut acc: usize = 1;
    for &d in shape {
        if d < 0 {
            return Err(OrtError::InvalidArgument(format!(
                "negative tensor dimension {d} in shape {shape:?}"
            )));
        }
        acc = acc
            .checked_mul(d as usize)
            .ok_or_else(|| OrtError::InvalidArgument("tensor element count overflow".to_string()))?;
    }
    Ok(acc)
}

// ============================================================================
// Minimal valid ONNX opset-17 protobuf model builder (pure Rust, zero deps)
// ============================================================================

fn pb_varint(buf: &mut Vec<u8>, mut v: u64) {
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            buf.push(byte | 0x80);
        } else {
            buf.push(byte);
            break;
        }
    }
}

fn pb_tag(buf: &mut Vec<u8>, field_num: u32, wire_type: u8) {
    pb_varint(buf, ((field_num as u64) << 3) | (wire_type as u64));
}

fn pb_int64(buf: &mut Vec<u8>, field_num: u32, val: i64) {
    pb_tag(buf, field_num, 0);
    pb_varint(buf, val as u64);
}

fn pb_bytes(buf: &mut Vec<u8>, field_num: u32, payload: &[u8]) {
    pb_tag(buf, field_num, 2);
    pb_varint(buf, payload.len() as u64);
    buf.extend_from_slice(payload);
}

fn pb_str(buf: &mut Vec<u8>, field_num: u32, s: &str) {
    pb_bytes(buf, field_num, s.as_bytes());
}

fn encode_value_info_f32(name: &str, shape: &[i64]) -> Vec<u8> {
    let mut tensor_shape = Vec::new();
    for &d in shape {
        let mut dim = Vec::new();
        pb_int64(&mut dim, 1, d);
        pb_bytes(&mut tensor_shape, 1, &dim);
    }
    let mut tensor_type = Vec::new();
    pb_int64(&mut tensor_type, 1, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT as i64);
    pb_bytes(&mut tensor_type, 2, &tensor_shape);

    let mut type_proto = Vec::new();
    pb_bytes(&mut type_proto, 1, &tensor_type);

    let mut vi = Vec::new();
    pb_str(&mut vi, 1, name);
    pb_bytes(&mut vi, 2, &type_proto);
    vi
}

fn encode_opset17_model(
    graph_name: &str,
    op_type: &str,
    inputs: &[(&str, &[i64])],
    outputs: &[(&str, &[i64])],
) -> Vec<u8> {
    let mut node = Vec::new();
    for (name, _) in inputs {
        pb_str(&mut node, 1, name);
    }
    for (name, _) in outputs {
        pb_str(&mut node, 2, name);
    }
    pb_str(&mut node, 3, "op0");
    pb_str(&mut node, 4, op_type);

    let mut graph = Vec::new();
    pb_bytes(&mut graph, 1, &node);
    pb_str(&mut graph, 2, graph_name);
    for (name, shape) in inputs {
        let vi = encode_value_info_f32(name, shape);
        pb_bytes(&mut graph, 11, &vi);
    }
    for (name, shape) in outputs {
        let vi = encode_value_info_f32(name, shape);
        pb_bytes(&mut graph, 12, &vi);
    }

    let mut opset = Vec::new();
    pb_str(&mut opset, 1, "");
    pb_int64(&mut opset, 2, 17);

    let mut model = Vec::new();
    pb_int64(&mut model, 1, 8); // ONNX IR version 8
    pb_bytes(&mut model, 7, &graph);
    pb_bytes(&mut model, 8, &opset);
    model
}

/// Generates a minimal valid ONNX opset-17 protobuf model performing `y = Relu(x)`.
pub fn build_minimal_opset17_relu_model(shape: &[i64]) -> Vec<u8> {
    encode_opset17_model("astra_reflex_relu_v17", "Relu", &[("x", shape)], &[("y", shape)])
}

/// Generates a minimal valid ONNX opset-17 protobuf model performing `z = Add(a, b)`.
pub fn build_minimal_opset17_add_model(shape: &[i64]) -> Vec<u8> {
    encode_opset17_model(
        "astra_reflex_add_v17",
        "Add",
        &[("a", shape), ("b", shape)],
        &[("z", shape)],
    )
}

// ============================================================================
// Apache-2.0 Detector Pre/Post-Processing Contracts:
//   RF-DETR-Nano, RF-DETR-Small, D-FINE-N (opset 17), YOLOX-Nano
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DetectorArch {
    RfDetrNano,
    RfDetrSmall,
    DFineN,
    YoloxNano,
}

#[derive(Debug, Clone, Serialize)]
pub struct DetectorSpec {
    pub arch: DetectorArch,
    pub model_family: &'static str,
    pub license: &'static str,
    pub opset: u32,
    pub input_width: usize,
    pub input_height: usize,
    pub input_layout: &'static str,
    pub input_names: &'static [&'static str],
    pub output_names: &'static [&'static str],
}

impl DetectorArch {
    pub fn spec(self) -> DetectorSpec {
        match self {
            DetectorArch::RfDetrNano => DetectorSpec {
                arch: self,
                model_family: "RF-DETR-Nano",
                license: "Apache-2.0",
                opset: 17,
                input_width: 384,
                input_height: 384,
                input_layout: "NCHW_RGB_IMAGENET",
                input_names: &["input"],
                output_names: &["dets", "labels"],
            },
            DetectorArch::RfDetrSmall => DetectorSpec {
                arch: self,
                model_family: "RF-DETR-Small",
                license: "Apache-2.0",
                opset: 17,
                input_width: 512,
                input_height: 512,
                input_layout: "NCHW_RGB_IMAGENET",
                input_names: &["input"],
                output_names: &["dets", "labels"],
            },
            DetectorArch::DFineN => DetectorSpec {
                arch: self,
                model_family: "D-FINE-N",
                license: "Apache-2.0",
                opset: 17,
                input_width: 640,
                input_height: 640,
                input_layout: "NCHW_RGB_UNIT",
                input_names: &["images", "orig_target_sizes"],
                output_names: &["labels", "boxes", "scores"],
            },
            DetectorArch::YoloxNano => DetectorSpec {
                arch: self,
                model_family: "YOLOX-Nano",
                license: "Apache-2.0",
                opset: 17,
                input_width: 416,
                input_height: 416,
                input_layout: "NCHW_RGB_LETTERBOX_255",
                input_names: &["images"],
                output_names: &["output"],
            },
        }
    }
}

/// Normalized object detection emitted by all Tier-A/S0 detectors.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Detection {
    pub class_id: u32,
    pub label: String,
    pub score: f32,
    /// Normalized top-left X coordinate in `[0.0, 1.0]`.
    pub x: f32,
    /// Normalized top-left Y coordinate in `[0.0, 1.0]`.
    pub y: f32,
    /// Normalized width in `[0.0, 1.0]`.
    pub w: f32,
    /// Normalized height in `[0.0, 1.0]`.
    pub h: f32,
}

/// Preprocessed NCHW tensor plus letterbox metadata needed to unproject boxes back to `[0, 1]`.
#[derive(Debug, Clone)]
pub struct PreprocessedInput {
    pub shape: [i64; 4],
    pub nchw: Vec<f32>,
    pub scale: f32,
    pub pad_x: f32,
    pub pad_y: f32,
    pub src_width: usize,
    pub src_height: usize,
}

/// Preprocesses an interleaved RGB (`3` Bpp) or RGBA (`4` Bpp) frame according to the detector contract.
pub fn preprocess_detector_frame(
    arch: DetectorArch,
    pixels: &[u8],
    src_width: usize,
    src_height: usize,
    bpp: usize,
) -> Result<PreprocessedInput, OrtError> {
    if src_width == 0 || src_height == 0 || (bpp != 3 && bpp != 4) {
        return Err(OrtError::InvalidArgument(format!(
            "invalid image dimensions {src_width}x{src_height} bpp={bpp}"
        )));
    }
    let expected_len = src_width
        .checked_mul(src_height)
        .and_then(|n| n.checked_mul(bpp))
        .ok_or_else(|| OrtError::InvalidArgument("image size overflow".to_string()))?;
    if pixels.len() != expected_len {
        return Err(OrtError::InvalidArgument(format!(
            "pixel buffer len {} != expected {expected_len}",
            pixels.len()
        )));
    }

    let spec = arch.spec();
    let dst_w = spec.input_width;
    let dst_h = spec.input_height;
    let plane = dst_w * dst_h;
    let mut nchw = vec![0.0f32; 3 * plane];

    match arch {
        DetectorArch::RfDetrNano | DetectorArch::RfDetrSmall => {
            const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
            const STD: [f32; 3] = [0.229, 0.224, 0.225];
            for dy in 0..dst_h {
                let sy = (dy * src_height) / dst_h;
                for dx in 0..dst_w {
                    let sx = (dx * src_width) / dst_w;
                    let base = (sy * src_width + sx) * bpp;
                    let idx = dy * dst_w + dx;
                    nchw[idx] = (pixels[base] as f32 / 255.0 - MEAN[0]) / STD[0];
                    nchw[plane + idx] = (pixels[base + 1] as f32 / 255.0 - MEAN[1]) / STD[1];
                    nchw[2 * plane + idx] = (pixels[base + 2] as f32 / 255.0 - MEAN[2]) / STD[2];
                }
            }
            Ok(PreprocessedInput {
                shape: [1, 3, dst_h as i64, dst_w as i64],
                nchw,
                scale: 1.0,
                pad_x: 0.0,
                pad_y: 0.0,
                src_width,
                src_height,
            })
        }
        DetectorArch::DFineN => {
            for dy in 0..dst_h {
                let sy = (dy * src_height) / dst_h;
                for dx in 0..dst_w {
                    let sx = (dx * src_width) / dst_w;
                    let base = (sy * src_width + sx) * bpp;
                    let idx = dy * dst_w + dx;
                    nchw[idx] = pixels[base] as f32 / 255.0;
                    nchw[plane + idx] = pixels[base + 1] as f32 / 255.0;
                    nchw[2 * plane + idx] = pixels[base + 2] as f32 / 255.0;
                }
            }
            Ok(PreprocessedInput {
                shape: [1, 3, dst_h as i64, dst_w as i64],
                nchw,
                scale: 1.0,
                pad_x: 0.0,
                pad_y: 0.0,
                src_width,
                src_height,
            })
        }
        DetectorArch::YoloxNano => {
            // YOLOX uses top-left aspect-preserving letterbox with constant pad 114.0.
            nchw.fill(114.0);
            let scale = (dst_w as f32 / src_width as f32).min(dst_h as f32 / src_height as f32);
            let resized_w = ((src_width as f32 * scale).round() as usize).clamp(1, dst_w);
            let resized_h = ((src_height as f32 * scale).round() as usize).clamp(1, dst_h);
            for dy in 0..resized_h {
                let sy = ((dy as f32 / scale) as usize).min(src_height - 1);
                for dx in 0..resized_w {
                    let sx = ((dx as f32 / scale) as usize).min(src_width - 1);
                    let base = (sy * src_width + sx) * bpp;
                    let idx = dy * dst_w + dx;
                    nchw[idx] = pixels[base] as f32;
                    nchw[plane + idx] = pixels[base + 1] as f32;
                    nchw[2 * plane + idx] = pixels[base + 2] as f32;
                }
            }
            Ok(PreprocessedInput {
                shape: [1, 3, dst_h as i64, dst_w as i64],
                nchw,
                scale,
                pad_x: 0.0,
                pad_y: 0.0,
                src_width,
                src_height,
            })
        }
    }
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

fn resolve_label(class_id: u32, class_labels: &[&str]) -> String {
    class_labels
        .get(class_id as usize)
        .map(|s| (*s).to_string())
        .unwrap_or_else(|| format!("class_{class_id}"))
}

fn normalize_box_xywh(x: f32, y: f32, w: f32, h: f32) -> Option<(f32, f32, f32, f32)> {
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
        return None;
    }
    let x1 = x.clamp(0.0, 1.0);
    let y1 = y.clamp(0.0, 1.0);
    let x2 = (x + w).clamp(0.0, 1.0);
    let y2 = (y + h).clamp(0.0, 1.0);
    let nw = (x2 - x1).max(0.0);
    let nh = (y2 - y1).max(0.0);
    if nw <= 0.0 || nh <= 0.0 {
        return None;
    }
    Some((x1, y1, nw, nh))
}

/// Post-processes `RF-DETR-Nano` / `RF-DETR-Small` outputs:
/// - `dets`: `[num_queries * 4]` normalized `(cx, cy, w, h)`
/// - `logits`: `[num_queries * num_classes]` raw class logits (sigmoid activated)
pub fn postprocess_rf_detr(
    dets_cxcywh: &[f32],
    logits: &[f32],
    num_queries: usize,
    num_classes: usize,
    score_threshold: f32,
    max_detections: usize,
    class_labels: &[&str],
) -> Vec<Detection> {
    if num_queries == 0
        || num_classes == 0
        || dets_cxcywh.len() < num_queries * 4
        || logits.len() < num_queries * num_classes
    {
        return Vec::new();
    }
    let mut out = Vec::new();
    for q in 0..num_queries {
        let mut best_cls = 0usize;
        let mut best_score = f32::NEG_INFINITY;
        let row = &logits[q * num_classes..(q + 1) * num_classes];
        for (c, &logit) in row.iter().enumerate() {
            if !logit.is_finite() {
                continue;
            }
            let prob = sigmoid(logit);
            if prob > best_score {
                best_score = prob;
                best_cls = c;
            }
        }
        if best_score < score_threshold || !best_score.is_finite() {
            continue;
        }
        let b = &dets_cxcywh[q * 4..(q + 1) * 4];
        let x = b[0] - 0.5 * b[2];
        let y = b[1] - 0.5 * b[3];
        if let Some((nx, ny, nw, nh)) = normalize_box_xywh(x, y, b[2], b[3]) {
            out.push(Detection {
                class_id: best_cls as u32,
                label: resolve_label(best_cls as u32, class_labels),
                score: best_score,
                x: nx,
                y: ny,
                w: nw,
                h: nh,
            });
        }
    }
    out.sort_by(|a, b| b.score.total_cmp(&a.score));
    out.truncate(max_detections);
    out
}

/// Post-processes `D-FINE-N` (opset 17) outputs:
/// - `labels`: `[N]` class ids
/// - `boxes_xyxy`: `[N * 4]` pixel-space `(x1, y1, x2, y2)` relative to `orig_width x orig_height`
/// - `scores`: `[N]` confidence scores in `[0, 1]`
#[allow(clippy::too_many_arguments)]
pub fn postprocess_dfine_n(
    labels: &[i64],
    boxes_xyxy: &[f32],
    scores: &[f32],
    orig_width: f32,
    orig_height: f32,
    score_threshold: f32,
    max_detections: usize,
    class_labels: &[&str],
) -> Vec<Detection> {
    if orig_width <= 0.0 || orig_height <= 0.0 {
        return Vec::new();
    }
    let n = labels.len().min(scores.len()).min(boxes_xyxy.len() / 4);
    let mut out = Vec::new();
    for i in 0..n {
        let score = scores[i];
        if !score.is_finite() || score < score_threshold || labels[i] < 0 {
            continue;
        }
        let b = &boxes_xyxy[i * 4..(i + 1) * 4];
        let x = b[0] / orig_width;
        let y = b[1] / orig_height;
        let w = (b[2] - b[0]) / orig_width;
        let h = (b[3] - b[1]) / orig_height;
        if let Some((nx, ny, nw, nh)) = normalize_box_xywh(x, y, w, h) {
            let cid = labels[i] as u32;
            out.push(Detection {
                class_id: cid,
                label: resolve_label(cid, class_labels),
                score,
                x: nx,
                y: ny,
                w: nw,
                h: nh,
            });
        }
    }
    out.sort_by(|a, b| b.score.total_cmp(&a.score));
    out.truncate(max_detections);
    out
}

/// Post-processes `YOLOX-Nano` decoded output `[num_proposals * (5 + num_classes)]`
/// (`cx, cy, w, h, obj_conf, cls_0..cls_{C-1}` in letterboxed input pixel space)
/// with class-aware IoU NMS, returning normalized `[0, 1]` detections.
#[allow(clippy::too_many_arguments)]
pub fn postprocess_yolox_nano(
    raw_output: &[f32],
    num_proposals: usize,
    num_classes: usize,
    prep: &PreprocessedInput,
    score_threshold: f32,
    nms_iou_threshold: f32,
    max_detections: usize,
    class_labels: &[&str],
) -> Vec<Detection> {
    let stride = 5 + num_classes;
    if num_proposals == 0
        || num_classes == 0
        || raw_output.len() < num_proposals * stride
        || prep.scale <= 0.0
        || prep.src_width == 0
        || prep.src_height == 0
    {
        return Vec::new();
    }

    let inv_w = 1.0 / prep.src_width as f32;
    let inv_h = 1.0 / prep.src_height as f32;
    let mut candidates = Vec::new();

    for p in 0..num_proposals {
        let row = &raw_output[p * stride..(p + 1) * stride];
        let obj = row[4];
        if !obj.is_finite() || obj <= 0.0 {
            continue;
        }
        let mut best_cls = 0usize;
        let mut best_cls_score = f32::NEG_INFINITY;
        for c in 0..num_classes {
            let s = row[5 + c];
            if s.is_finite() && s > best_cls_score {
                best_cls_score = s;
                best_cls = c;
            }
        }
        let score = obj * best_cls_score;
        if !score.is_finite() || score < score_threshold {
            continue;
        }
        let cx = (row[0] - prep.pad_x) / prep.scale;
        let cy = (row[1] - prep.pad_y) / prep.scale;
        let bw = row[2] / prep.scale;
        let bh = row[3] / prep.scale;
        let x = (cx - 0.5 * bw) * inv_w;
        let y = (cy - 0.5 * bh) * inv_h;
        if let Some((nx, ny, nw, nh)) = normalize_box_xywh(x, y, bw * inv_w, bh * inv_h) {
            candidates.push(Detection {
                class_id: best_cls as u32,
                label: resolve_label(best_cls as u32, class_labels),
                score,
                x: nx,
                y: ny,
                w: nw,
                h: nh,
            });
        }
    }

    candidates.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<Detection> = Vec::new();
    for cand in candidates {
        if kept.len() >= max_detections {
            break;
        }
        let suppressed = kept.iter().any(|k| {
            k.class_id == cand.class_id && box_iou(k, &cand) > nms_iou_threshold
        });
        if !suppressed {
            kept.push(cand);
        }
    }
    kept
}

fn box_iou(a: &Detection, b: &Detection) -> f32 {
    let ax2 = a.x + a.w;
    let ay2 = a.y + a.h;
    let bx2 = b.x + b.w;
    let by2 = b.y + b.h;
    let ix1 = a.x.max(b.x);
    let iy1 = a.y.max(b.y);
    let ix2 = ax2.min(bx2);
    let iy2 = ay2.min(by2);
    let iw = (ix2 - ix1).max(0.0);
    let ih = (iy2 - iy1).max(0.0);
    let inter = iw * ih;
    let union = a.w * a.h + b.w * b.h - inter;
    if union <= 1e-12 {
        0.0
    } else {
        inter / union
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_ort_dynamic_load_and_iobinding_relu_and_add() {
        let rt = match OrtRuntime::load_default() {
            Ok(rt) => rt,
            Err(err) => {
                if std::env::var("ASTRA_REQUIRE_ORT").as_deref() == Ok("1") {
                    panic!("dlopen local libonnxruntime failed: {err}");
                }
                eprintln!("[ort_dynamic] skipping live ORT dylib test (libonnxruntime unavailable): {err}");
                return;
            }
        };
        assert!(rt.api_version() >= 17 && rt.api_version() <= 24);
        assert!(
            rt.available_providers()
                .iter()
                .any(|p| p == "CPUExecutionProvider"),
            "expected CPUExecutionProvider in {:?}",
            rt.available_providers()
        );

        // 1. Live opset-17 Relu with BindOutputToDevice + RunWithBinding + GetBoundOutputValues.
        let relu_bytes = build_minimal_opset17_relu_model(&[1, 4]);
        let relu_session = rt
            .create_session_from_bytes(&relu_bytes, true, 1)
            .expect("create opset-17 Relu session");
        assert_eq!(relu_session.input_names(), &["x"]);
        assert_eq!(relu_session.output_names(), &["y"]);

        let input_x = [-3.5f32, 0.0, 2.25, -0.01];
        let outs = relu_session
            .run_f32_io_binding(&[("x", &[1, 4], &input_x)], &["y"])
            .expect("RunWithBinding Relu succeeds");
        assert_eq!(outs.len(), 1);
        assert_eq!(outs[0].shape, vec![1, 4]);
        assert_eq!(outs[0].data, vec![0.0, 0.0, 2.25, 0.0]);

        // 2. Live opset-17 Add with explicit preallocated BindOutput + RunWithBinding + GetBoundOutputValues.
        let add_bytes = build_minimal_opset17_add_model(&[2, 2]);
        let add_session = rt
            .create_session_from_bytes(&add_bytes, false, 1)
            .expect("create opset-17 Add session");
        let a = [1.5f32, -2.0, 4.25, 0.5];
        let b = [2.5f32, 5.0, -1.25, 3.5];
        let add_outs = add_session
            .run_f32_preallocated_io_binding(
                &[("a", &[2, 2], &a), ("b", &[2, 2], &b)],
                &[("z", &[2, 2], 4)],
            )
            .expect("RunWithBinding Add succeeds");
        assert_eq!(add_outs.len(), 1);
        assert_eq!(add_outs[0].shape, vec![2, 2]);
        assert_eq!(add_outs[0].data, vec![4.0, 3.0, 3.0, 4.0]);
    }

    #[test]
    fn detector_contracts_rf_detr_dfine_and_yolox_are_apache2_and_normalized() {
        for arch in [
            DetectorArch::RfDetrNano,
            DetectorArch::RfDetrSmall,
            DetectorArch::DFineN,
            DetectorArch::YoloxNano,
        ] {
            let spec = arch.spec();
            assert_eq!(spec.license, "Apache-2.0");
            assert_eq!(spec.opset, 17);
        }

        let labels = ["obstacle", "coin", "popup"];

        // RF-DETR-Nano preprocess + postprocess.
        let rgb = vec![128u8; 64 * 48 * 3];
        let prep_rf = preprocess_detector_frame(DetectorArch::RfDetrNano, &rgb, 64, 48, 3)
            .expect("rf-detr preprocess");
        assert_eq!(prep_rf.shape, [1, 3, 384, 384]);
        let rf_dets = postprocess_rf_detr(
            &[0.5, 0.5, 0.2, 0.4, 0.2, 0.2, 0.1, 0.1],
            &[-3.0, 2.5, -4.0, -4.0, -4.0, -4.0],
            2,
            3,
            0.5,
            10,
            &labels,
        );
        assert_eq!(rf_dets.len(), 1);
        assert_eq!(rf_dets[0].label, "coin");
        assert!((rf_dets[0].x - 0.4).abs() < 1e-5);
        assert!((rf_dets[0].y - 0.3).abs() < 1e-5);

        // D-FINE-N preprocess + postprocess.
        let prep_df = preprocess_detector_frame(DetectorArch::DFineN, &rgb, 64, 48, 3)
            .expect("d-fine preprocess");
        assert_eq!(prep_df.shape, [1, 3, 640, 640]);
        let df_dets = postprocess_dfine_n(
            &[0, 2],
            &[32.0, 12.0, 64.0, 36.0, 0.0, 0.0, 16.0, 12.0],
            &[0.92, 0.30],
            64.0,
            48.0,
            0.5,
            10,
            &labels,
        );
        assert_eq!(df_dets.len(), 1);
        assert_eq!(df_dets[0].label, "obstacle");
        assert!((df_dets[0].x - 0.5).abs() < 1e-5);
        assert!((df_dets[0].w - 0.5).abs() < 1e-5);

        // YOLOX-Nano letterbox preprocess + NMS postprocess.
        let rgb_vga = vec![128u8; 640 * 480 * 3];
        let prep_yx = preprocess_detector_frame(DetectorArch::YoloxNano, &rgb_vga, 640, 480, 3)
            .expect("yolox preprocess");
        assert_eq!(prep_yx.shape, [1, 3, 416, 416]);
        let s = prep_yx.scale;
        // Two overlapping proposals for class 0 -> NMS keeps only the higher score.
        let raw = [
            320.0 * s, 240.0 * s, 128.0 * s, 96.0 * s, 0.9, 0.95, 0.05, 0.0,
            322.0 * s, 240.0 * s, 128.0 * s, 96.0 * s, 0.8, 0.85, 0.05, 0.0,
        ];
        let yx_dets = postprocess_yolox_nano(&raw, 2, 3, &prep_yx, 0.5, 0.45, 10, &labels);
        assert_eq!(yx_dets.len(), 1);
        assert_eq!(yx_dets[0].label, "obstacle");
        assert!((yx_dets[0].w - 0.2).abs() < 1e-3);
    }
}
