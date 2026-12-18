//! Astra Navi Desktop v7.5 S0/S1 Local Reflex Engine (`astra-reflex`).
//!
//! Modules:
//! - [`ort_dynamic`]: Real dynamic ONNX Runtime C API binding (`libonnxruntime.so.1.21.0`),
//!   `OrtIoBinding`, CUDA EP (`enable_cuda_graph = "1"`) + CPU fallback, and Apache-2.0
//!   detector contracts (`RF-DETR-Nano/Small`, `D-FINE-N`, `YOLOX-Nano`).
//! - [`kinematics`]: Fast grayscale block-matching optical flow, dynamic
//!   `libnvidia-opticalflow.so.1` probe (`NvofFlowEngine`), and 2D Kalman kinematic lead / TTC.
//! - [`reflex_graph`]: Tier-A strictly declarative `ReflexGraph` JSON executor with
//!   lock-free atomic `TunableParams` updates and Action DSL output.
//! - [`wasi_reflex`]: Tier-B synchronous WASI-0.3 micro-controller executed via real local
//!   `wasmtime 51.0.1` (`50_000` fuel, `4 MiB` RAM, zero `--dir` preopens, `.cwasm` AOT).
//! - [`shm`]: Exact 64-byte `ANHF v2` `ShmemControlPlane`, 64-slot `ActionCommandRing`,
//!   `memmap2` attachment, and `CLOCK_MONOTONIC_RAW` timestamps.

pub mod kinematics;
pub mod ort_dynamic;
pub mod reflex_graph;
pub mod shm;
pub mod wasi_reflex;
