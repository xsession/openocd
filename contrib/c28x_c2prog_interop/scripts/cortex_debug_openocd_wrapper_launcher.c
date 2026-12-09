#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>

static int needs_quote(const char *s) {
    return !*s || strchr(s, ' ') || strchr(s, '\t') || strchr(s, '"');
}

static char *quote_arg(const char *s) {
    if (!needs_quote(s)) {
        char *copy = malloc(strlen(s) + 1);
        if (copy) strcpy(copy, s);
        return copy;
    }
    size_t n = strlen(s);
    char *q = malloc(n + 3);
    if (!q) return NULL;
    q[0] = '"';
    memcpy(q + 1, s, n);
    q[n + 1] = '"';
    q[n + 2] = 0;
    return q;
}

int main(int argc, char **argv) {
    char script[MAX_PATH];
    if (!GetModuleFileNameA(NULL, script, MAX_PATH)) return 2;
    char *dot = strrchr(script, '.');
    if (dot) *dot = '\0';
    strcat(script, ".py");

    size_t len = strlen(script) + 32;
    for (int i = 1; i < argc; i++) len += strlen(argv[i]) + 8;
    char *cmd = calloc(len, 1);
    if (!cmd) return 3;
    const char *python = "C:/Python313/python.exe";
    if (GetFileAttributesA(python) == INVALID_FILE_ATTRIBUTES) python = "python.exe";
    strcat(cmd, "\"");
    strcat(cmd, python);
    strcat(cmd, "\" ");
    char *qs = quote_arg(script);
    strcat(cmd, qs);
    for (int i = 1; i < argc; i++) {
        char *q = quote_arg(argv[i]);
        strcat(cmd, " ");
        strcat(cmd, q);
        free(q);
    }
    free(qs);

    HANDLE job = CreateJobObjectA(NULL, NULL);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info;
        memset(&info, 0, sizeof(info));
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info, sizeof(info))) {
            CloseHandle(job);
            job = NULL;
        }
    }

    STARTUPINFOA si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    memset(&pi, 0, sizeof(pi));
    if (!CreateProcessA(NULL, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
        fprintf(stderr, "failed to start Python wrapper: %lu\n%s\n", GetLastError(), cmd);
        if (job) CloseHandle(job);
        return 4;
    }
    if (job) AssignProcessToJobObject(job, pi.hProcess);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 0;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    return (int)code;
}
