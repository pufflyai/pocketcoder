# ADR: Run desktop workloads in disposable virtual machines

Status: Proposed in PC-257. Provider qualification is pending.

## Context

RB 4.A.6 requires desktop tests to run on macOS and Windows. Each job needs a fresh VM, the same workload API and limits as Linux, and retained results after the VM is destroyed.

## Decision

- Use Tart on dedicated Apple Silicon hosts for macOS arm64. Preload a pinned macOS image with the required Xcode release. Clone that image for each job and delete the clone and its disks at the end. Use the applicable Apple software terms and the Tart release's license when preparing the hosts. [Tart quick start](https://tart.run/quick-start/) · [Tart license](https://github.com/openai/tart/blob/main/LICENSE) · [Apple software terms](https://www.apple.com/legal/sla/)
- Use an Azure Flexible Virtual Machine Scale Set for Windows x64. Launch a fresh VM from a pinned Windows 11 Enterprise image version in an eligible Dev/Test subscription. Give it a private NIC and no cloud identity. Delete the VM, OS disk and NIC after the job. [Azure Windows client images](https://learn.microsoft.com/azure/virtual-machines/windows/client-images) · [Azure VM deletion](https://learn.microsoft.com/azure/virtual-machines/delete)

The template declares the operating system and a pinned image. The controller places the job on the corresponding provider. The same execution API reports exit status, cancellation, deadline and retained outputs. The guest runs the template command as an unprivileged user. Desktop test images must start a local user session when the test framework needs a display.

The provider holds infrastructure credentials outside the guest. The guest receives a workspace-scoped bootstrap credential and the same expiring job credentials as Linux. It has no host mounts, cloud metadata access or inbound public endpoint. Stop writers before collecting bounded outputs. Use the workspace ID to find and delete a VM if the controller loses the launch or cleanup reply. A provider-side deadline must still reclaim the VM when the controller is offline.

## Cost and startup

| Provider | Budget reference | Start time to plan for |
| --- | --- | --- |
| Tart | $599 was the US list price for the base M4 Mac mini at launch. Budget separately for memory, disk, host operations and any required Tart license. [Apple launch pricing](https://www.apple.com/newsroom/2024/10/apples-new-mac-mini-is-more-mighty-more-mini-and-built-for-apple-intelligence/) | Allow 60 seconds from clone to guest ready with the image already on the host. Published Tart experience reports 15 to 45 seconds or longer to guest IP. [Tart cold-boot report](https://github.com/openai/tart/issues/903) |
| Azure | In East US, the public D4s v5 rates sampled on 8 December 2026 were $0.192 per hour for base compute and $0.376 per hour for a Windows Server VM. Price the licensed Windows 11 Dev/Test offer, disks and networking separately. [Azure retail prices API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices) | Budget five minutes from request to guest ready for the first pilot. Measure the actual image and region before setting a placement budget. |

These are planning figures. Measure time to guest ready and time to deletion on both pools. Track compute, image storage and retained output costs independently.

## Qualification

- Build and run a small desktop app test in each pool through the workload API. Read its exit code and output digest after provider inventory confirms deletion of the VM and its disks.
- Repeat with a failing test, cancellation, controller restart during cleanup and an expired deadline. Confirm the guest credential stops working and the pool reports no remaining job resources.
- Use a licensed Apple host and an eligible Azure subscription for those checks. Both pools need qualification before templates that target them can be published.
