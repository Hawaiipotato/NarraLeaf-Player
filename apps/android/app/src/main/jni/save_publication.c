#define _FILE_OFFSET_BITS 64
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <limits.h>
#include <linux/fs.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

// Use the exact UTF-8 bytes of a single component, including supplementary characters.
static int read_name(JNIEnv *env, jbyteArray bytes, char *name) {
    jsize length = (*env)->GetArrayLength(env, bytes);
    if (length < 1 || length > NAME_MAX) return 0;
    (*env)->GetByteArrayRegion(env, bytes, 0, length, (jbyte *)name);
    if ((*env)->ExceptionCheck(env)) return 0;
    name[length] = '\0';
    return !memchr(name, '\0', length) && !strchr(name, '/') &&
           strcmp(name, ".") != 0 && strcmp(name, "..") != 0;
}

// INT_MIN for identity mismatch, -errno before the switch, +errno from renameat2, 0 on success.
JNIEXPORT jint JNICALL
Java_cn_mewbaka_narraleaf_player_PrivateSavePublication_renameChecked(
        JNIEnv *env, jobject self, jint parent, jbyteArray source, jbyteArray target,
        jlong device, jlong inode, jboolean replace, jlong original_device, jlong original_inode) {
    (void)self;
    char from[NAME_MAX + 1], to[NAME_MAX + 1];
    if (!read_name(env, source, from) || !read_name(env, target, to)) return -EINVAL;

    struct stat file;
    if (fstatat(parent, from, &file, AT_SYMLINK_NOFOLLOW) != 0) return -errno;
    if (!S_ISREG(file.st_mode) || file.st_nlink != 1 || file.st_uid != getuid() ||
        (jlong)file.st_dev != device || (jlong)file.st_ino != inode) return INT_MIN;

    unsigned int flags = RENAME_NOREPLACE;
    if (replace) {
        // Existing saves are protected by the app-wide writer lock through verification.
        struct stat original;
        if (fstatat(parent, to, &original, AT_SYMLINK_NOFOLLOW) != 0) return -errno;
        if (!S_ISREG(original.st_mode) || original.st_nlink != 1 || original.st_uid != getuid() ||
            (jlong)original.st_dev != original_device || (jlong)original.st_ino != original_inode ||
            original.st_dev != file.st_dev || original.st_ino == file.st_ino) return INT_MIN;
        flags = 0;
    }

    // Bionic exposes the wrapper from API 30. Use the ABI's syscall number on all APIs.
    if (syscall(__NR_renameat2, parent, from, parent, to, flags) == 0) return 0;
    return errno;
}
