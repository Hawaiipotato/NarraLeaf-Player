LOCAL_PATH := $(call my-dir)

include $(CLEAR_VARS)
LOCAL_MODULE := save_publication
LOCAL_SRC_FILES := save_publication.c
include $(BUILD_SHARED_LIBRARY)
