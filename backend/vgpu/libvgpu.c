/*
 * 706 Workshop vGPU Interposer (lib706vgpu.so)
 *
 * Lightweight LD_PRELOAD / /etc/ld.so.preload library that enforces per-device
 * VRAM limits and rewrites reported GPU model names for NVML (nvidia-smi, pynvml)
 * and CUDA Driver API (PyTorch, TensorFlow, vLLM, Ollama, llama.cpp).
 *
 * Environment variable:
 *   VGPU_SPECS="NVIDIA GeForce RTX 3060 12GB:12288;NVIDIA GeForce RTX 4060:8192"
 *   (semicolon-separated entries indexed by container-visible GPU index 0..N-1;
 *    each entry is "<ModelName>:<MemoryMiB>")
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_VGPUS 16
#define MODEL_NAME_MAX 96
#define ALLOC_TABLE_SIZE 65536
#define ALLOC_TABLE_MASK (ALLOC_TABLE_SIZE - 1)

#define CUDA_SUCCESS 0
#define CUDA_ERROR_OUT_OF_MEMORY 2
#define NVML_SUCCESS 0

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

static vgpu_spec_t g_specs[MAX_VGPUS];
static int g_spec_count = 0;
static volatile int g_initialized = 0;
static volatile int g_init_lock = 0;

static volatile int g_alloc_lock = 0;
static alloc_entry_t g_alloc_table[ALLOC_TABLE_SIZE];
static unsigned long long g_used_bytes[MAX_VGPUS];

static inline void spin_lock(volatile int *lock) {
    while (__atomic_test_and_set(lock, __ATOMIC_ACQUIRE)) {
        /* spin */
    }
}

static inline void spin_unlock(volatile int *lock) {
    __atomic_clear(lock, __ATOMIC_RELEASE);
}

static void init_specs(void) {
    if (__atomic_load_n(&g_initialized, __ATOMIC_ACQUIRE)) {
        return;
    }
    spin_lock(&g_init_lock);
    if (!g_initialized) {
        const char *env = getenv("VGPU_SPECS");
        if (env && env[0] != '\0') {
            const char *p = env;
            int idx = 0;
            while (*p && idx < MAX_VGPUS) {
                const char *semi = strchr(p, ';');
                size_t seg_len = semi ? (size_t)(semi - p) : strlen(p);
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
                        unsigned long long mib = strtoull(colon + 1, NULL, 10);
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
    typedef int (*fn_t)(int *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuCtxGetDevice");
    }
    int dev = 0;
    if (real_fn && real_fn(&dev) == CUDA_SUCCESS && dev >= 0 && dev < MAX_VGPUS) {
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
    /* Table full: still track usage conservatively */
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
    typedef int (*fn_t)(void *, unsigned int *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "nvmlDeviceGetIndex");
    }
    unsigned int idx = 0;
    if (real_fn && real_fn(device, &idx) == NVML_SUCCESS) {
        return (int)idx;
    }
    return -1;
}

int nvmlDeviceGetName(void *device, char *name, unsigned int length) {
    typedef int (*fn_t)(void *, char *, unsigned int);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "nvmlDeviceGetName");
    }
    if (!real_fn) return 999;
    int rc = real_fn(device, name, length);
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
    typedef int (*fn_t)(void *, nvmlMemory_t *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "nvmlDeviceGetMemoryInfo");
    }
    if (!real_fn) return 999;
    int rc = real_fn(device, memory);
    if (rc == NVML_SUCCESS && memory) {
        int idx = nvml_device_index(device);
        const vgpu_spec_t *spec = get_spec(idx);
        if (spec) {
            unsigned long long limit = spec->limit_bytes;
            if (memory->total > 0 && limit > memory->total) {
                limit = memory->total;
            }
            unsigned long long used = memory->used;
            if (used > limit) {
                used = limit;
            }
            memory->total = limit;
            memory->used = used;
            memory->free = limit - used;
        }
    }
    return rc;
}

int nvmlDeviceGetMemoryInfo_v2(void *device, nvmlMemory_v2_t *memory) {
    typedef int (*fn_t)(void *, nvmlMemory_v2_t *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "nvmlDeviceGetMemoryInfo_v2");
    }
    if (!real_fn) return 999;
    int rc = real_fn(device, memory);
    if (rc == NVML_SUCCESS && memory) {
        int idx = nvml_device_index(device);
        const vgpu_spec_t *spec = get_spec(idx);
        if (spec) {
            unsigned long long limit = spec->limit_bytes;
            if (memory->total > 0 && limit > memory->total) {
                limit = memory->total;
            }
            unsigned long long used = memory->used;
            if (used > limit) {
                used = limit;
            }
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
    typedef int (*fn_t)(char *, int, int);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuDeviceGetName");
    }
    if (!real_fn) return 1;
    int rc = real_fn(name, len, dev);
    if (rc == CUDA_SUCCESS && name && len > 0) {
        const vgpu_spec_t *spec = get_spec(dev);
        if (spec && spec->model_name[0]) {
            snprintf(name, (size_t)len, "%s", spec->model_name);
        }
    }
    return rc;
}

int cuDeviceTotalMem_v2(size_t *bytes, int dev) {
    typedef int (*fn_t)(size_t *, int);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuDeviceTotalMem_v2");
    }
    if (!real_fn) return 1;
    int rc = real_fn(bytes, dev);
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
    typedef int (*fn_t)(unsigned int *, int);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuDeviceTotalMem");
    }
    if (!real_fn) return 1;
    int rc = real_fn(bytes, dev);
    if (rc == CUDA_SUCCESS && bytes) {
        const vgpu_spec_t *spec = get_spec(dev);
        if (spec && spec->limit_bytes < (unsigned long long)(*bytes)) {
            *bytes = (unsigned int)spec->limit_bytes;
        }
    }
    return rc;
}

int cuMemGetInfo_v2(size_t *free_mem, size_t *total_mem) {
    typedef int (*fn_t)(size_t *, size_t *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemGetInfo_v2");
    }
    if (!real_fn) return 1;
    int rc = real_fn(free_mem, total_mem);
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
    typedef int (*fn_t)(uint64_t *, size_t);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemAlloc_v2");
    }
    if (!real_fn) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = real_fn(dptr, bytesize);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemAlloc(uint64_t *dptr, unsigned int bytesize) {
    return cuMemAlloc_v2(dptr, (size_t)bytesize);
}

int cuMemAllocPitch_v2(uint64_t *dptr, size_t *pPitch, size_t WidthInBytes, size_t Height, unsigned int ElementSizeBytes) {
    typedef int (*fn_t)(uint64_t *, size_t *, size_t, size_t, unsigned int);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemAllocPitch_v2");
    }
    if (!real_fn) return 1;
    int dev = current_cuda_device();
    size_t est = WidthInBytes * Height;
    if (!check_and_reserve(dev, est)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = real_fn(dptr, pPitch, WidthInBytes, Height, ElementSizeBytes);
    if (rc == CUDA_SUCCESS && dptr) {
        size_t actual = (pPitch && *pPitch > 0) ? (*pPitch * Height) : est;
        record_alloc(dev, *dptr, actual);
    }
    return rc;
}

int cuMemAllocManaged(uint64_t *dptr, size_t bytesize, unsigned int flags) {
    typedef int (*fn_t)(uint64_t *, size_t, unsigned int);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemAllocManaged");
    }
    if (!real_fn) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = real_fn(dptr, bytesize, flags);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemAllocAsync(uint64_t *dptr, size_t bytesize, void *hStream) {
    typedef int (*fn_t)(uint64_t *, size_t, void *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemAllocAsync");
    }
    if (!real_fn) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = real_fn(dptr, bytesize, hStream);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemAllocFromPoolAsync(uint64_t *dptr, size_t bytesize, void *pool, void *hStream) {
    typedef int (*fn_t)(uint64_t *, size_t, void *, void *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemAllocFromPoolAsync");
    }
    if (!real_fn) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, bytesize)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = real_fn(dptr, bytesize, pool, hStream);
    if (rc == CUDA_SUCCESS && dptr) {
        record_alloc(dev, *dptr, bytesize);
    }
    return rc;
}

int cuMemFree_v2(uint64_t dptr) {
    typedef int (*fn_t)(uint64_t);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemFree_v2");
    }
    if (!real_fn) return 1;
    int rc = real_fn(dptr);
    if (rc == CUDA_SUCCESS) {
        record_free(dptr);
    }
    return rc;
}

int cuMemFree(uint64_t dptr) {
    return cuMemFree_v2(dptr);
}

int cuMemFreeAsync(uint64_t dptr, void *hStream) {
    typedef int (*fn_t)(uint64_t, void *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemFreeAsync");
    }
    if (!real_fn) return 1;
    int rc = real_fn(dptr, hStream);
    if (rc == CUDA_SUCCESS) {
        record_free(dptr);
    }
    return rc;
}

int cuMemCreate(uint64_t *handle, size_t size, const void *prop, unsigned long long flags) {
    typedef int (*fn_t)(uint64_t *, size_t, const void *, unsigned long long);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemCreate");
    }
    if (!real_fn) return 1;
    int dev = current_cuda_device();
    if (!check_and_reserve(dev, size)) {
        return CUDA_ERROR_OUT_OF_MEMORY;
    }
    int rc = real_fn(handle, size, prop, flags);
    if (rc == CUDA_SUCCESS && handle) {
        record_alloc(dev, (*handle) ^ 0x5a5a5a5a5a5a5a5aULL, size);
    }
    return rc;
}

int cuMemRelease(uint64_t handle) {
    typedef int (*fn_t)(uint64_t);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuMemRelease");
    }
    if (!real_fn) return 1;
    int rc = real_fn(handle);
    if (rc == CUDA_SUCCESS) {
        record_free(handle ^ 0x5a5a5a5a5a5a5a5aULL);
    }
    return rc;
}

static void *lookup_hook(const char *symbol) {
    if (!symbol) return NULL;
    if (strcmp(symbol, "cuDeviceGetName") == 0) return (void *)cuDeviceGetName;
    if (strcmp(symbol, "cuDeviceTotalMem") == 0 || strcmp(symbol, "cuDeviceTotalMem_v2") == 0) return (void *)cuDeviceTotalMem_v2;
    if (strcmp(symbol, "cuMemGetInfo") == 0 || strcmp(symbol, "cuMemGetInfo_v2") == 0) return (void *)cuMemGetInfo_v2;
    if (strcmp(symbol, "cuMemAlloc") == 0 || strcmp(symbol, "cuMemAlloc_v2") == 0) return (void *)cuMemAlloc_v2;
    if (strcmp(symbol, "cuMemAllocPitch") == 0 || strcmp(symbol, "cuMemAllocPitch_v2") == 0) return (void *)cuMemAllocPitch_v2;
    if (strcmp(symbol, "cuMemAllocManaged") == 0) return (void *)cuMemAllocManaged;
    if (strcmp(symbol, "cuMemAllocAsync") == 0) return (void *)cuMemAllocAsync;
    if (strcmp(symbol, "cuMemAllocFromPoolAsync") == 0) return (void *)cuMemAllocFromPoolAsync;
    if (strcmp(symbol, "cuMemFree") == 0 || strcmp(symbol, "cuMemFree_v2") == 0) return (void *)cuMemFree_v2;
    if (strcmp(symbol, "cuMemFreeAsync") == 0) return (void *)cuMemFreeAsync;
    if (strcmp(symbol, "cuMemCreate") == 0) return (void *)cuMemCreate;
    if (strcmp(symbol, "cuMemRelease") == 0) return (void *)cuMemRelease;
    return NULL;
}

int cuGetProcAddress(const char *symbol, void **pfn, int cudaVersion, uint64_t flags) {
    typedef int (*fn_t)(const char *, void **, int, uint64_t);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuGetProcAddress");
    }
    if (!real_fn) return 1;
    int rc = real_fn(symbol, pfn, cudaVersion, flags);
    if (rc == CUDA_SUCCESS && pfn && *pfn) {
        init_specs();
        if (g_spec_count > 0) {
            void *hook = lookup_hook(symbol);
            if (hook) {
                *pfn = hook;
            }
        }
    }
    return rc;
}

int cuGetProcAddress_v2(const char *symbol, void **pfn, int cudaVersion, uint64_t flags, void *symbolStatus) {
    typedef int (*fn_t)(const char *, void **, int, uint64_t, void *);
    static fn_t real_fn = NULL;
    if (!real_fn) {
        real_fn = (fn_t)dlsym(RTLD_NEXT, "cuGetProcAddress_v2");
    }
    if (!real_fn) return 1;
    int rc = real_fn(symbol, pfn, cudaVersion, flags, symbolStatus);
    if (rc == CUDA_SUCCESS && pfn && *pfn) {
        init_specs();
        if (g_spec_count > 0) {
            void *hook = lookup_hook(symbol);
            if (hook) {
                *pfn = hook;
            }
        }
    }
    return rc;
}
