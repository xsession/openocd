group "default" {
  targets = ["linux-amd64", "windows-x86_64"]
}

group "all" {
  targets = ["linux-amd64", "linux-arm64", "windows-x86_64"]
}

variable "JOBS" {
  default = "0"
}

target "linux-amd64" {
  context = "."
  dockerfile = "docker/Dockerfile.linux-package"
  target = "export"
  platforms = ["linux/amd64"]
  args = {
    JOBS = "${JOBS}"
  }
  output = ["type=local,dest=artifacts/linux/amd64"]
}

target "linux-arm64" {
  inherits = ["linux-amd64"]
  platforms = ["linux/arm64"]
  output = ["type=local,dest=artifacts/linux/arm64"]
}

target "windows-x86_64" {
  context = "."
  dockerfile = "docker/Dockerfile.windows-cross"
  target = "export"
  platforms = ["linux/amd64"]
  args = {
    JOBS = "${JOBS}"
  }
  output = ["type=local,dest=artifacts/windows"]
}
