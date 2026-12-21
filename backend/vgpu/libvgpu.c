/*
 * 706 Workshop vGPU Interposer (lib706vgpu.so)
 *
 * Lightweight LD_PRELOAD / /etc/ld.so.preload library that enforces per-device
 * VRAM limits and rewrites reported GPU model names for NVML (nvidia-smi, pynvml)
 * and CUDA Driver API (PyTorch, TensorFlow, vLLM, Ollama, llama.cpp).
 *
 * Supports both direct PLT linking and dynamic dlopen(RTLD_LOCAL) + dlsym()
 * used by modern NVIDIA drivers (550/570/620+) and nvidia-smi.
 *
 * Spec source (checked in order):
 *   1) Environment variable VGPU_SPECS
 *   2) Config file /etc/706-vgpu.conf
 * Format:
 *   "NVIDIA GeForce RTX 3050 6GB:6144;NVIDIA GeForce RTX 4060:8192"
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if defined(__linux__) && defined(__x86_64__) && defined(__GLIBC__)
/* Keep the preload library usable with CentOS 7's libdl as well as modern glibc. */
__asm__(".symver dlvsym,dlvsym@GLIBC_2.2.5");
#endif

#define MAX_VGPUS 16
#define MODEL_NAME_MAX 96
#define ALLOC_TABLE_SIZE 65536
#define ALLOC_TABLE_MASK (ALLOC_TABLE_SIZE - 1)
#define VGPU_CONF_PATH "/etc/706-vgpu.conf"

#define CUDA_SUCCESS 0
#define CUDA_ERROR_OUT_OF_MEMORY 2
#define NVML_SUCCESS 0
#define NVML_ERROR_INSUFFICIENT_SIZE 7

typedef struct {
    int configured;
    char model_name[MODEL_NAME_MAX];
    unsigned long long limit_bytes;
} vgpu_spec_t;

typedef struct {
    uint64_t key;
    uint64_t size;
    int dev;
    int state; /* 0 = empty, 1 = occupied, 2 = tombstone */
} alloc_entry_t;

typedef struct {
    unsigned long long total;
    unsigned long long free;
    unsigned long long used;
} nvmlMemory_t;

typedef struct {
    unsigned int version;
    unsigned long long total;
    unsigned long long reserved;
    unsigned long long free;
    unsigned long long used;
} nvmlMemory_v2_t;

typedef struct {
    unsigned int pid;
    unsigned long long usedGpuMemory;
    unsigned int gpuInstanceId;
    unsigned int computeInstanceId;
} nvmlProcessInfo_v2_t;

typedef struct {
    unsigned int pid;
    unsigned long long usedGpuMemory;
} nvmlProcessInfo_v1_t;

static vgpu_spec_t g_specs[MAX_VGPUS];
static int g_spec_count = 0;
static volatile int g_initialized = 0;
static volatile int g_init_lock = 0;

static volatile int g_alloc_lock = 0;
static alloc_entry_t g_alloc_table[ALLOC_TABLE_SIZE];
static unsigned long long g_used_bytes[MAX_VGPUS];

/* Saved real function pointers (works for both RTLD_NEXT and dlopen(RTLD_LOCAL)) */
typedef void *(*dlsym_fn_t)(void *, const char *);
static dlsym_fn_t g_real_dlsym = NULL;
static void *g_nvml_handle = NULL;
static void *g_cuda_handle = NULL;

static int (*g_real_nvmlDeviceGetIndex)(void *, unsigned int *) = NULL;
static int (*g_real_nvmlDeviceGetName)(void *, char *, unsigned int) = NULL;
static int (*g_real_nvmlDeviceGetMemoryInfo)(void *, nvmlMemory_t *) = NULL;
static int (*g_real_nvmlDeviceGetMemoryInfo_v2)(void *, nvmlMemory_v2_t *) = NULL;
static int (*g_real_nvmlDeviceGetComputeRunningProcesses_v3)(void *, unsigned int *, nvmlProcessInfo_v2_t *) = NULL;
static int (*g_real_nvmlDeviceGetComputeRunningProcesses_v2)(void *, unsigned int *, nvmlProcessInfo_v2_t *) = NULL;
static int (*g_real_nvmlDeviceGetComputeRunningProcesses)(void *, unsigned int *, nvmlProcessInfo_v1_t *) = NULL;

static int (*g_real_cuCtxGetDevice)(int *) = NULL;
static int (*g_real_cuDeviceGetName)(char *, int, int) = NULL;
static int (*g_real_cuDeviceTotalMem_v2)(size_t *, int) = NULL;
static int (*g_real_cuDeviceTotalMem)(unsigned int *, int) = NULL;
static int (*g_real_cuMemGetInfo_v2)(size_t *, size_t *) = NULL;
static int (*g_real_cuMemAlloc_v2)(uint64_t *, size_t) = NULL;
static int (*g_real_cuMemAllocPitch_v2)(uint64_t *, size_t *, size_t, size_t, unsigned int) = NULL;
static int (*g_real_cuMemAllocManaged)(uint64_t *, size_t, unsigned int) = NULL;
static int (*g_real_cuMemAllocAsync)(uint64_t *, size_t, void *) = NULL;
static int (*g_real_cuMemAllocFromPoolAsync)(uint64_t *, size_t, void *, void *) = NULL;
static int (*g_real_cuMemFree_v2)(uint64_t) = NULL;
static int (*g_real_cuMemFreeAsync)(uint64_t, void *) = NULL;
static int (*g_real_cuMemCreate)(uint64_t *, size_t, const void *, unsigned long long) = NULL;
static int (*g_real_cuMemRelease)(uint64_t) = NULL;
static int (*g_real_cuGetProcAddress)(const char *, void **, int, uint64_t) = NULL;
static int (*g_real_cuGetProcAddress_v2)(const char *, void **, int, uint64_t, void *) = NULL;

static inline void spin_lock(volatile int *lock) {
    while (__atomic_test_and_set(lock, __ATOMIC_ACQUIRE)) {
        /* spin */
    }
}

static inline void spin_unlock(volatile int *lock) {
    __atomic_clear(lock, __ATOMIC_RELEASE);
}

static dlsym_fn_t resolve_real_dlsym(void) {
    dlsym_fn_t fn = __atomic_load_n(&g_real_dlsym, __ATOMIC_ACQUIRE);
    if (fn) return fn;
    const char *versions[] = {"GLIBC_2.34", "GLIBC_2.2.5", "GLIBC_2.17", "GLIBC_2.4", "GLIBC_2.0"};
    for (size_t i = 0; i < sizeof(versions) / sizeof(versions[0]); i++) {
        fn = (dlsym_fn_t)dlvsym(RTLD_NEXT, "dlsym", versions[i]);
        if (fn) {
            __atomic_store_n(&g_real_dlsym, fn, __ATOMIC_RELEASE);
            return fn;
        }
    }
    return NULL;
}

static void *raw_dlsym(void *handle, const char *symbol) {
    dlsym_fn_t fn = resolve_real_dlsym();
    if (!fn) return NULL;
    return fn(handle, symbol);
}

static void *resolve_nvml_sym(const char *symbol) {
    void *h = __atomic_load_n(&g_nvml_handle, __ATOMIC_ACQUIRE);
    if (h) {
        void *p = raw_dlsym(h, symbol);
        if (p) return p;
    }
    return raw_dlsym(RTLD_NEXT, symbol);
}

static void *resolve_cuda_sym(const char *symbol) {
    void *h = __atomic_load_n(&g_cuda_handle, __ATOMIC_ACQUIRE);
    if (h) {
        void *p = raw_dlsym(h, symbol);
        if (p) return p;
    }
    return raw_dlsym(RTLD_NEXT, symbol);
}

static unsigned long long parse_u64(const char *s, size_t max_len) {
    unsigned long long val = 0;
    for (size_t i = 0; i < max_len && s[i]; i++) {
        char c = s[i];
        if (c >= '0' && c <= '9') {
            val = val * 10ULL + (unsigned long long)(c - '0');
        } else {
            break;
        }
    }
    return val;
}

static void parse_specs_str(const char *env) {
    if (!env || env[0] == '\0') return;
    const char *p = env;
    int idx = 0;
    while (*p && idx < MAX_VGPUS) {
        const char *semi = strchr(p, ';');
        size_t seg_len = semi ? (size_t)(semi - p) : strlen(p);
        while (seg_len > 0 && (p[seg_len - 1] == '\n' || p[seg_len - 1] == '\r' || p[seg_len - 1] == ' ')) {
            seg_len--;
        }
        if (seg_len > 0) {
            const char *colon = NULL;
            for (size_t i = seg_len; i > 0; i--) {
                if (p[i - 1] == ':') {
                    colon = p + (i - 1);
                    break;
                }
            }
            if (colon && colon > p) {
                size_t name_len = (size_t)(colon - p);
                if (name_len >= MODEL_NAME_MAX) {
                    name_len = MODEL_NAME_MAX - 1;
                }
                memcpy(g_specs[idx].model_name, p, name_len);
                g_specs[idx].model_name[name_len] = '\0';
                size_t num_len = seg_len - (size_t)((colon + 1) - p);
                unsigned long long mib = parse_u64(colon + 1, num_len);
                if (mib > 0) {
                    g_specs[idx].limit_bytes = mib * 1024ULL * 1024ULL;
                    g_specs[idx].configured = 1;
                }
            }
        }
        idx++;
        if (!semi) break;
        p = semi + 1;
    }
    g_spec_count = idx;
}

static void init_specs(void) {
    if (__atomic_load_n(&g_initialized, __ATOMIC_ACQUIRE)) {
        return;
    }
    spin_lock(&g_init_lock);
    if (!g_initialized) {
        const char *env = getenv("VGPU_SPECS");
        if (env && env[0] != '\0') {
            parse_specs_str(env);
        } else {
            int fd = open(VGPU_CONF_PATH, O_RDONLY);
            if (fd >= 0) {
                char buf[2048];
                ssize_t n = read(fd, buf, sizeof(buf) - 1);
                close(fd);
                if (n > 0) {
                    buf[n] = '\0';
                    parse_specs_str(buf);
                }
            }
        }
        __atomic_store_n(&g_initialized, 1, __ATOMIC_RELEASE);
    }
    spin_unlock(&g_init_lock);
}

static const vgpu_spec_t *get_spec(int idx) {
    init_specs();
    if (idx < 0 || idx >= g_spec_count || idx >= MAX_VGPUS) {
        return NULL;
    }
    if (!g_specs[idx].configured) {
        return NULL;
    }
    return &g_specs[idx];
}

static inline uint32_t hash_key(uint64_t k) {
    k ^= k >> 33;
    k *= 0xff51afd7ed558ccdULL;
    k ^= k >> 33;
    k *= 0xc4ceb9fe1a85ec53ULL;
    k ^= k >> 33;
    return (uint32_t)(k & ALLOC_TABLE_MASK);
}

static int current_cuda_device(void) {
    if (!g_real_cuCtxGetDevice) {
        g_real_cuCtxGetDevice = (int (*)(int *))resolve_cuda_sym("cuCtxGetDevice");
    }
    int dev = 0;
    if (g_real_cuCtxGetDevice && g_real_cuCtxGetDevice(&dev) == CUDA_SUCCESS && dev >= 0 && dev < MAX_VGPUS) {
        return dev;
    }
    return 0;
}

static int check_and_reserve(int dev, size_t bytesize) {
    const vgpu_spec_t *spec = get_spec(dev);
    if (!spec || bytesize == 0) {
        return 1;
    }
    spin_lock(&g_alloc_lock);
    int ok = (g_used_bytes[dev] + (unsigned long long)bytesize <= spec->limit_bytes);
    spin_unlock(&g_alloc_lock);
    return ok;
}

static void record_alloc(int dev, uint64_t key, size_t bytesize) {
    if (key == 0 || bytesize == 0 || dev < 0 || dev >= MAX_VGPUS) {
        return;
    }
    if (!get_spec(dev)) {
        return;
    }
    spin_lock(&g_alloc_lock);
    uint32_t slot = hash_key(key);
    int first_tomb = -1;
    for (uint32_t i = 0; i < ALLOC_TABLE_SIZE; i++) {
        uint32_t idx = (slot + i) & ALLOC_TABLE_MASK;
        int st = g_alloc_table[idx].state;
        if (st == 1 && g_alloc_table[idx].key == key) {
            int old_dev = g_alloc_table[idx].dev;
            if (old_dev >= 0 && old_dev < MAX_VGPUS && g_used_bytes[old_dev] >= g_alloc_table[idx].size) {
                g_used_bytes[old_dev] -= g_alloc_table[idx].size;
            }
            g_alloc_table[idx].dev = dev;
            g_alloc_table[idx].size = (uint64_t)bytesize;
            g_used_bytes[dev] += (uint64_t)bytesize;
            spin_unlock(&g_alloc_lock);
            return;
        }
        if (st == 2 && first_tomb < 0) {
            first_tomb = (int)idx;
        } else if (st == 0) {
            uint32_t target = (first_tomb >= 0) ? (uint32_t)first_tomb : idx;
            g_alloc_table[target].key = key;
            g_alloc_table[target].size = (uint64_t)bytesize;
            g_alloc_table[target].dev = dev;
            g_alloc_table[target].state = 1;
            g_used_bytes[dev] += (uint64_t)bytesize;
            spin_unlock(&g_alloc_lock);
            return;
        }
    }
    g_used_bytes[dev] += (uint64_t)bytesize;
    spin_unlock(&g_alloc_lock);
}

static void record_free(uint64_t key) {
    if (key == 0) {
        return;
    }
    init_specs();
    if (g_spec_count == 0) {
        return;
    }
    spin_lock(&g_alloc_lock);
    uint32_t slot = hash_key(key);
    for (uint32_t i = 0; i < ALLOC_TABLE_SIZE; i++) {
        uint32_t idx = (slot + i) & ALLOC_TABLE_MASK;
        int st = g_alloc_table[idx].state;
        if (st == 0) {
            break;
        }
        if (st == 1 && g_alloc_table[idx].key == key) {
            int dev = g_alloc_table[idx].dev;
            if (dev >= 0 && dev < MAX_VGPUS) {
                if (g_used_bytes[dev] >= g_alloc_table[idx].size) {
                    g_used_bytes[dev] -= g_alloc_table[idx].size;
                } else {
                    g_used_bytes[dev] = 0;
                }
            }
            g_alloc_table[idx].state = 2;
            break;
        }
    }
    spin_unlock(&g_alloc_lock);
}

/* ========================== NVML Hooks ========================== */

static int nvml_device_index(void *device) {
    if (!g_real_nvmlDeviceGetIndex) {
        g_real_nvmlDeviceGetIndex = (int (*)(void *, unsigned int *))resolve_nvml_sym("nvmlDeviceGetIndex");
    }
    unsigned int idx = 0;
    if (g_real_nvmlDeviceGetIndex && g_real_nvmlDeviceGetIndex(device, &idx) == NVML_SUCCESS) {
        return (int)idx;
    }
    return -1;
}

static unsigned long long container_nvml_used_bytes(void *device, unsigned long long fallback_used, unsigned long long limit) {
    nvmlProcessInfo_v2_t procs2[64];
    unsigned int count = 64;
    if (!g_real_nvmlDeviceGetComputeRunningProcesses_v3) {
        g_real_nvmlDeviceGetComputeRunningProcesses_v3 =
            (int (*)(void *, unsigned int *, nvmlProcessInfo_v2_t *))resolve_nvml_sym("nvmlDeviceGetComputeRunningProcesses_v3");
    }
    if (g_real_nvmlDeviceGetComputeRunningProcesses_v3) {
        int rc = g_real_nvmlDeviceGetComputeRunningProcesses_v3(device, &count, procs2);
        if (rc == NVML_SUCCESS || rc == NVML_ERROR_INSUFFICIENT_SIZE) {
            unsigned long long sum = 0;
            unsigned int n = count < 64 ? count : 64;
            for (unsigned int i = 0; i < n; i++) {
                if (procs2[i].usedGpuMemory != (unsigned long long)-1) {
                    sum += procs2[i].usedGpuMemory;
                }
            }
            return sum > limit ? limit : sum;
        }
    }
    count = 64;
    if (!g_real_nvmlDeviceGetComputeRunningProcesses_v2) {
        g_real_nvmlDeviceGetComputeRunningProcesses_v2 =
            (int (*)(void *, unsigned int *, nvmlProcessInfo_v2_t *))resolve_nvml_sym("nvmlDeviceGetComputeRunningProcesses_v2");
    }
    if (g_real_nvmlDeviceGetComputeRunningProcesses_v2) {
        int rc = g_real_nvmlDeviceGetComputeRunningProcesses_v2(device, &count, procs2);
        if (rc == NVML_SUCCESS || rc == NVML_ERROR_INSUFFICIENT_SIZE) {
            unsigned long long sum = 0;
            unsigned int n = count < 64 ? count : 64;
            for (unsigned int i = 0; i < n; i++) {
                if (procs2[i].usedGpuMemory != (unsigned long long)-1) {
                    sum += procs2[i].usedGpuMemory;
                }
            }
            return sum > limit ? limit : sum;
        }
    }
    nvmlProcessInfo_v1_t procs1[64];
    count = 64;
    if (!g_real_nvmlDeviceGetComputeRunningProcesses) {
        g_real_nvmlDeviceGetComputeRunningProcesses =
            (int (*)(void *, unsigned int *, nvmlProcessInfo_v1_t *))resolve_nvml_sym("nvmlDeviceGetComputeRunningProcesses");
    }
    if (g_real_nvmlDeviceGetComputeRunningProcesses) {
        int rc = g_real_nvmlDeviceGetComputeRunningProcesses(device, &count, procs1);
        if (rc == NVML_SUCCESS || rc == NVML_ERROR_INSUFFICIENT_SIZE) {
            unsigned long long sum = 0;
            unsigned int n = count < 64 ? count : 64;
            for (unsigned int i = 0; i < n; i++) {
                if (procs1[i].usedGpuMemory != (unsigned long long)-1) {
                    sum += procs1[i].usedGpuMemory;
                }
            }
            return sum > limit ? limit : sum;
        }
    }
    return fallback_used > limit ? limit : fallback_used;
}

int nvmlDeviceGetName(void *device, char *name, unsigned int length) {
    if (!g_real_nvmlDeviceGetName) {
        g_real_nvmlDeviceGetName = (int (*)(void *, char *, unsigned int))resolve_nvml_sym("nvmlDeviceGetName");
    }
    if (!g_real_nvmlDeviceGetName) return 999;
    int rc = g_real_nvmlDeviceGetName(device, name, length);
    if (rc == NVML_SUCCESS && name && length > 0) {
        int idx = nvml_device_index(device);
        const vgpu_spec_t *spec = get_spec(idx);
        if (spec && spec->model_name[0]) {
            snprintf(name, (size_t)length, "%s", spec->model_name);
        }
    }
    return rc;
}

int nvmlDeviceGetMemoryInfo(void *device, nvmlMemory_t *memory) {
    if (!g_real_nvmlDeviceGetMemoryInfo) {
        g_real_nvmlDeviceGetMemoryInfo = (int (*)(void *, nvmlMemory_t *))resolve_nvml_sym("nvmlDeviceGetMemoryInfo");
    }
    if (!g_real_nvmlDeviceGetMemoryInfo) return 999;
    int rc = g_real_nvmlDeviceGetMemoryInfo(device, memory);
    if (rc == NVML_SUCCESS && memory) {
        int idx = nvml_device_index(device);
        const vgpu_spec_t *spec = get_spec(idx);
        if (spec) {
            unsigned long long limit = spec->limit_bytes;
            if (memory->total > 0 && limit > memory->total) {
                limit = memory->total;
            }
            unsigned long long used = container_nvml_used_bytes(device, memory->used, limit);
            memory->total = limit;
            memory->used = used;
            memory->free = limit - used;
        }
    }
    return rc;
}

int nvmlDeviceGetMemoryInfo_v2(void *device, nvmlMemory_v2_t *memory) {
    if (!g_real_nvmlDeviceGetMemoryInfo_v2) {
        g_real_nvmlDeviceGetMemoryInfo_v2 = (int (*)(void *, nvmlMemory_v2_t *))resolve_nvml_sym("nvmlDeviceGetMemoryInfo_v2");
    }
    if (!g_real_nvmlDeviceGetMemoryInfo_v2) return 999;
    int rc = g_real_nvmlDeviceGetMemoryInfo_v2(device, memory);
    if (rc == NVML_SUCCESS && memory) {
        int idx = nvml_device_index(device);
        const vgpu_spec_t *spec = get_spec(idx);
        if (spec) {
            unsigned long long limit = spec->limit_bytes;
            if (memory->total > 0 && limit > memory->total) {
                limit = memory->total;
            }
            unsigned long long used = container_nvml_used_bytes(device, memory->used, limit);
            memory->total = limit;
            memory->reserved = 0;
            memory->used = used;
            memory->free = limit - used;
        }
    }
    return rc;
}

/* ========================== CUDA Driver Hooks ========================== */

int cuDeviceGetName(char *name, int len, int dev) {
    if (!g_real_cuDeviceGetName) {
        g_real_cuDeviceGetName = (int (*)(char *, int, int))resolve_cuda_sym("cuDeviceGetName");
    }
    if (!g_real_cuDeviceGetName) return 1;
    int rc = g_real_cuDeviceGetName(name, len, dev);
    if (rc == CUDA_SUCCESS && name && len > 0) {
        const vgpu_spec_t *spec = get_spec(dev);
        if (spec && spec->model_name[0]) {
            snprintf(name, (size_t)len, "%s", spec->model_name);
        }
    }
    return rc;
}

int cuDeviceTotalMem_v2(size_t *bytes, int dev) {
    if (!g_real_cuDeviceTotalMem_v2) {
        g_real_cuDeviceTotalMem_v2 = (int (*)(size_t *, int))resolve_cuda_sym("cuDeviceTotalMem_v2");
    }
    if (!g_real_cuDeviceTotalMem_v2) return 1;
    int rc = g_real_cuDeviceTotalMem_v2(bytes, dev);
    if (rc == CUDA_SUCCESS && bytes) {
        const vgpu_spec_t *spec = get_spec(dev);
        if (spec) {
            size_t limit = (size_t)spec->limit_bytes;
            if (*bytes == 0 || limit < *bytes) {
                *bytes = limit;
            }
        }
    }
    return rc;
}

int cuDeviceTotalMem(unsigned int *bytes, int dev) {
    if (!g_real_cuDeviceTotalMem) {
        g_real_cuDeviceTotalMem = (int (*)(unsigned int *, int))resolve_cuda_sym("cuDeviceTotalMem");
    }
    if (!g_real_cuDeviceTotalMem) return 1;
    int rc = g_real_cuDeviceTotalMem(bytes, dev);
    if (rc == CUDA_SUCCESS && bytes) {
        const vgpu_spec_t *spec = get_spec(dev);
        if (spec && spec->limit_bytes < (unsigned long long)(*bytes)) {
            *bytes = (unsigned int)spec->limit_bytes;
        }
    }
    return rc;
}

int cuMemGetInfo_v2(size_t *free_mem, size_t *total_mem) {
    if (!g_real_cuMemGetInfo_v2) {
        g_real_cuMemGetInfo_v2 = (int (*)(size_t *, size_t *))resolve_cuda_sym("cuMemGetInfo_v2");
    }
    if (!g_real_cuMemGetInfo_v2) return 1;
    int rc = g_real_cuMemGetInfo_v2(free_mem, total_mem);
    if (rc == CUDA_SUCCESS) {
        int dev = current_cuda_device();
        const vgpu_spec_t *spec = get_spec(dev);
        if (spec) {
            size_t limit = (size_t)spec->limit_bytes;
            if (total_mem && (*total_mem == 0 || limit < *total_mem)) {
                *total_mem = limit;
            }
            if (free_mem) {
                spin_lock(&g_alloc_lock);
                unsigned long long used = g_used_bytes[dev];
                spin_unlock(&g_alloc_lock);
                size_t virt_free = (used < spec->limit_bytes) ? (size_t)(spec->limit_bytes - used) : 0;
                if (*free_mem > virt_free) {
                    *free_mem = virt_free;
                }
            }
        }
    }
    return rc;
}

int cuMemGetInfo(unsigned int *free_mem, unsigned int *total_mem) {
    size_t f = 0, t = 0;
    int rc = cuMemGetInfo_v2(&f, &t);
    if (rc == CUDA_SUCCESS) {
        if (free_mem) *free_mem = (unsigned int)(f > 0xffffffffULL ? 0xffffffffU : f);
        if (total_mem) *total_mem = (unsigned int)(t > 0xffffffffULL ? 0xffffffffU : t);
    }
    return rc;
}

int cuMemAlloc_v2(uint64_t *dptr, size_t bytesize) {
    if (!g_real_cuMemAlloc_v2) {
        g_real_cuMemAlloc_v2 = (int (*)(uint64_t *, size_t))resolve_cuda_sym("cuMemAlloc_v2");
    }
    if (!g_real_cuMemAlloc_v2) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = g_real_cuMemAlloc_v2(dptr, bytesize);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemAlloc(uint64_t *dptr, unsigned int bytesize) {
    return cuMemAlloc_v2(dptr, (size_t)bytesize);
}

int cuMemAllocPitch_v2(uint64_t *dptr, size_t *pPitch, size_t WidthInBytes, size_t Height, unsigned int ElementSizeBytes) {
    if (!g_real_cuMemAllocPitch_v2) {
        g_real_cuMemAllocPitch_v2 = (int (*)(uint64_t *, size_t *, size_t, size_t, unsigned int))resolve_cuda_sym("cuMemAllocPitch_v2");
    }
    if (!g_real_cuMemAllocPitch_v2) return 1;
    int dev = current_cuda_device();
    size_t est = WidthInBytes * Height;
    if (!check_and_reserve(dev, est)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = g_real_cuMemAllocPitch_v2(dptr, pPitch, WidthInBytes, Height, ElementSizeBytes);
    if (rc == CUDA_SUCCESS && dptr) {
        size_t actual = (pPitch && *pPitch > 0) ? (*pPitch * Height) : est;
        record_alloc(dev, *dptr, actual);
    }
    return rc;
}

int cuMemAllocManaged(uint64_t *dptr, size_t bytesize, unsigned int flags) {
    if (!g_real_cuMemAllocManaged) {
        g_real_cuMemAllocManaged = (int (*)(uint64_t *, size_t, unsigned int))resolve_cuda_sym("cuMemAllocManaged");
    }
    if (!g_real_cuMemAllocManaged) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = g_real_cuMemAllocManaged(dptr, bytesize, flags);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemAllocAsync(uint64_t *dptr, size_t bytesize, void *hStream) {
    if (!g_real_cuMemAllocAsync) {
        g_real_cuMemAllocAsync = (int (*)(uint64_t *, size_t, void *))resolve_cuda_sym("cuMemAllocAsync");
    }
    if (!g_real_cuMemAllocAsync) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = g_real_cuMemAllocAsync(dptr, bytesize, hStream);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemAllocFromPoolAsync(uint64_t *dptr, size_t bytesize, void *pool, void *hStream) {
    if (!g_real_cuMemAllocFromPoolAsync) {
        g_real_cuMemAllocFromPoolAsync = (int (*)(uint64_t *, size_t, void *, void *))resolve_cuda_sym("cuMemAllocFromPoolAsync");
    }
    if (!g_real_cuMemAllocFromPoolAsync) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = g_real_cuMemAllocFromPoolAsync(dptr, bytesize, pool, hStream);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemFree_v2(uint64_t dptr) {
    if (!g_real_cuMemFree_v2) {
        g_real_cuMemFree_v2 = (int (*)(uint64_t))resolve_cuda_sym("cuMemFree_v2");
    }
    if (!g_real_cuMemFree_v2) return 1;
    int rc = g_real_cuMemFree_v2(dptr);
    if (rc == CUDA_SUCCESS) {
        record_free(dptr);
    }
    return rc;
}

int cuMemFree(uint64_t dptr) {
    return cuMemFree_v2(dptr);
}

int cuMemFreeAsync(uint64_t dptr, void *hStream) {
    if (!g_real_cuMemFreeAsync) {
        g_real_cuMemFreeAsync = (int (*)(uint64_t, void *))resolve_cuda_sym("cuMemFreeAsync");
    }
    if (!g_real_cuMemFreeAsync) return 1;
    int rc = g_real_cuMemFreeAsync(dptr, hStream);
    if (rc == CUDA_SUCCESS) {
        record_free(dptr);
    }
    return rc;
}

int cuMemCreate(uint64_t *handle, size_t size, const void *prop, unsigned long long flags) {
    if (!g_real_cuMemCreate) {
        g_real_cuMemCreate = (int (*)(uint64_t *, size_t, const void *, unsigned long long))resolve_cuda_sym("cuMemCreate");
    }
    if (!g_real_cuMemCreate) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, size)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = g_real_cuMemCreate(handle, size, prop, flags);
    if (rc == CUDA_SUCCESS && handle) {
        record_alloc(dev, (*handle) ^ 0x5a5a5a5a5a5a5a5aULL, size);
    }
    return rc;
}

int cuMemRelease(uint64_t handle) {
    if (!g_real_cuMemRelease) {
        g_real_cuMemRelease = (int (*)(uint64_t))resolve_cuda_sym("cuMemRelease");
    }
    if (!g_real_cuMemRelease) return 1;
    int rc = g_real_cuMemRelease(handle);
    if (rc == CUDA_SUCCESS) {
        record_free(handle ^ 0x5a5a5a5a5a5a5a5aULL);
    }
    return rc;
}

static void *lookup_cuda_hook(const char *symbol) {
    if (!symbol) return NULL;
    if (strcmp(symbol, "cuDeviceGetName") == 0) return (void *)cuDeviceGetName;
    if (strcmp(symbol, "cuDeviceTotalMem") == 0) return (void *)cuDeviceTotalMem;
    if (strcmp(symbol, "cuDeviceTotalMem_v2") == 0) return (void *)cuDeviceTotalMem_v2;
    if (strcmp(symbol, "cuMemGetInfo") == 0) return (void *)cuMemGetInfo;
    if (strcmp(symbol, "cuMemGetInfo_v2") == 0) return (void *)cuMemGetInfo_v2;
    if (strcmp(symbol, "cuMemAlloc") == 0) return (void *)cuMemAlloc;
    if (strcmp(symbol, "cuMemAlloc_v2") == 0) return (void *)cuMemAlloc_v2;
    if (strcmp(symbol, "cuMemAllocPitch") == 0 || strcmp(symbol, "cuMemAllocPitch_v2") == 0) return (void *)cuMemAllocPitch_v2;
    if (strcmp(symbol, "cuMemAllocManaged") == 0) return (void *)cuMemAllocManaged;
    if (strcmp(symbol, "cuMemAllocAsync") == 0) return (void *)cuMemAllocAsync;
    if (strcmp(symbol, "cuMemAllocFromPoolAsync") == 0) return (void *)cuMemAllocFromPoolAsync;
    if (strcmp(symbol, "cuMemFree") == 0) return (void *)cuMemFree;
    if (strcmp(symbol, "cuMemFree_v2") == 0) return (void *)cuMemFree_v2;
    if (strcmp(symbol, "cuMemFreeAsync") == 0) return (void *)cuMemFreeAsync;
    if (strcmp(symbol, "cuMemCreate") == 0) return (void *)cuMemCreate;
    if (strcmp(symbol, "cuMemRelease") == 0) return (void *)cuMemRelease;
    return NULL;
}

int cuGetProcAddress(const char *symbol, void **pfn, int cudaVersion, uint64_t flags) {
    if (!g_real_cuGetProcAddress) {
        g_real_cuGetProcAddress = (int (*)(const char *, void **, int, uint64_t))resolve_cuda_sym("cuGetProcAddress");
    }
    if (!g_real_cuGetProcAddress) return 1;
    int rc = g_real_cuGetProcAddress(symbol, pfn, cudaVersion, flags);
    if (rc == CUDA_SUCCESS && pfn && *pfn) {
        init_specs();
        if (g_spec_count > 0) {
            void *hook = lookup_cuda_hook(symbol);
            if (hook) {
                *pfn = hook;
            }
        }
    }
    return rc;
}

int cuGetProcAddress_v2(const char *symbol, void **pfn, int cudaVersion, uint64_t flags, void *symbolStatus) {
    if (!g_real_cuGetProcAddress_v2) {
        g_real_cuGetProcAddress_v2 = (int (*)(const char *, void **, int, uint64_t, void *))resolve_cuda_sym("cuGetProcAddress_v2");
    }
    if (!g_real_cuGetProcAddress_v2) return 1;
    int rc = g_real_cuGetProcAddress_v2(symbol, pfn, cudaVersion, flags, symbolStatus);
    if (rc == CUDA_SUCCESS && pfn && *pfn) {
        init_specs();
        if (g_spec_count > 0) {
            void *hook = lookup_cuda_hook(symbol);
            if (hook) {
                *pfn = hook;
            }
        }
    }
    return rc;
}

/* ========================== dlsym Hook ========================== */

void *dlsym(void *handle, const char *symbol) {
    static __thread int in_dlsym = 0;
    dlsym_fn_t real_fn = resolve_real_dlsym();
    if (!real_fn) return NULL;
    if (in_dlsym || !symbol || handle == RTLD_NEXT) {
        return real_fn(handle, symbol);
    }

    /* Fast path: ignore everything except nvml* and cu* symbols */
    if (!((symbol[0] == 'n' && symbol[1] == 'v' && symbol[2] == 'm' && symbol[3] == 'l') ||
          (symbol[0] == 'c' && symbol[1] == 'u'))) {
        return real_fn(handle, symbol);
    }

    in_dlsym = 1;
    void *orig = real_fn(handle, symbol);
    if (orig && handle != RTLD_DEFAULT) {
        if (symbol[0] == 'n') {
            __atomic_store_n(&g_nvml_handle, handle, __ATOMIC_RELEASE);
            if (strcmp(symbol, "nvmlDeviceGetIndex") == 0) {
                g_real_nvmlDeviceGetIndex = (int (*)(void *, unsigned int *))orig;
            } else if (strcmp(symbol, "nvmlDeviceGetName") == 0) {
                g_real_nvmlDeviceGetName = (int (*)(void *, char *, unsigned int))orig;
                in_dlsym = 0;
                return (void *)nvmlDeviceGetName;
            } else if (strcmp(symbol, "nvmlDeviceGetMemoryInfo") == 0) {
                g_real_nvmlDeviceGetMemoryInfo = (int (*)(void *, nvmlMemory_t *))orig;
                in_dlsym = 0;
                return (void *)nvmlDeviceGetMemoryInfo;
            } else if (strcmp(symbol, "nvmlDeviceGetMemoryInfo_v2") == 0) {
                g_real_nvmlDeviceGetMemoryInfo_v2 = (int (*)(void *, nvmlMemory_v2_t *))orig;
                in_dlsym = 0;
                return (void *)nvmlDeviceGetMemoryInfo_v2;
            }
        } else if (symbol[0] == 'c' && !(symbol[1] == 'u' && symbol[2] == 'd' && symbol[3] == 'a')) {
            if (strncmp(symbol, "cuInit", 6) == 0 || strncmp(symbol, "cuDevice", 8) == 0 ||
                strncmp(symbol, "cuMem", 5) == 0 || strncmp(symbol, "cuCtx", 5) == 0 ||
                strncmp(symbol, "cuGetProcAddress", 16) == 0) {
                __atomic_store_n(&g_cuda_handle, handle, __ATOMIC_RELEASE);
            }
            if (strcmp(symbol, "cuGetProcAddress") == 0) {
                g_real_cuGetProcAddress = (int (*)(const char *, void **, int, uint64_t))orig;
                in_dlsym = 0;
                return (void *)cuGetProcAddress;
            } else if (strcmp(symbol, "cuGetProcAddress_v2") == 0) {
                g_real_cuGetProcAddress_v2 = (int (*)(const char *, void **, int, uint64_t, void *))orig;
                in_dlsym = 0;
                return (void *)cuGetProcAddress_v2;
            } else {
                void *hook = lookup_cuda_hook(symbol);
                if (hook) {
                    in_dlsym = 0;
                    return hook;
                }
            }
        }
    }
    in_dlsym = 0;
    return orig;
}
