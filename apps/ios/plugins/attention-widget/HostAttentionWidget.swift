import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

@main
struct HostAttentionWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: HostAttentionAttributes.self) { context in
      HStack(spacing: 12) {
        appIcon(size: 40)
        VStack(alignment: .leading, spacing: 8) {
          heading(context).font(.headline)
          phaseRow(context)
          counts(context.state)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding()
      .widgetURL(context.attributes.inboxURL(token: context.state.attentionToken))
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          appIcon(size: 28)
        }
        DynamicIslandExpandedRegion(.center) {
          heading(context)
        }
        DynamicIslandExpandedRegion(.bottom) {
          VStack { phaseRow(context); counts(context.state) }
        }
      } compactLeading: {
        HStack(spacing: 4) {
          appIcon(size: 20)
          if context.isStale { Image(systemName: "pause.circle") } else { badge(context.state) }
        }
      } compactTrailing: {
        if context.isStale { Image(systemName: "pause") }
        else if let start = startDate(context.state) { Text(start, style: .timer).monospacedDigit().frame(maxWidth: 56) }
        else if let phase = context.state.phase { Text(verbatim: phase).font(.caption).lineLimit(1) }
        else { Image(systemName: "tray") }
      } minimal: {
        badge(context.state)
      }
      .widgetURL(context.attributes.inboxURL(token: context.state.attentionToken))
    }
  }

  @ViewBuilder private func heading(_ context: ActivityViewContext<HostAttentionAttributes>) -> some View {
    if let title = context.state.conversationTitle {
      Text(verbatim: title).lineLimit(1).privacySensitive()
    } else {
      HStack(spacing: 6) {
        if let workspace = context.state.workspaceLabel {
          Text(verbatim: workspace).layoutPriority(1)
          Text("·").foregroundStyle(.secondary)
        }
        Text(verbatim: context.attributes.hostName)
      }.lineLimit(1)
    }
  }

  @ViewBuilder private func appIcon(size: CGFloat) -> some View {
    if let source = UIImage(named: "icon", in: .main, compatibleWith: nil) {
      // ActivityKit checks the bitmap size, not only SwiftUI's display frame.
      let bounds = CGRect(x: 0, y: 0, width: size, height: size)
      let thumbnail = UIGraphicsImageRenderer(size: bounds.size).image { _ in
        source.draw(in: bounds)
      }
      Image(uiImage: thumbnail)
        .renderingMode(.original)
        .resizable()
        .scaledToFit()
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.22))
        .accessibilityHidden(true)
    } else {
      Image(systemName: "desktopcomputer")
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
  }

  private func startDate(_ state: HostAttentionAttributes.ContentState) -> Date? {
    guard state.pendingApprovals + state.pendingQuestions == 0, state.runningSessions > 0,
          let ms = state.startedAtMs, ms > 0 else { return nil }
    let date = Date(timeIntervalSince1970: ms / 1000)
    return date <= Date() ? date : nil
  }

  @ViewBuilder private func phaseRow(_ context: ActivityViewContext<HostAttentionAttributes>) -> some View {
    if context.isStale, let paused = context.state.paused {
      Text(verbatim: paused).font(.caption)
    } else if let phase = context.state.phase {
      HStack {
        Text(verbatim: phase)
        if let start = startDate(context.state) { Text(start, style: .timer).monospacedDigit() }
      }.font(.subheadline)
    }
  }

  @ViewBuilder private func counts(_ state: HostAttentionAttributes.ContentState) -> some View {
    let hasPending = state.pendingApprovals > 0 || state.pendingQuestions > 0
    // The phase already describes a single running session. Keep the count for digest-only updates.
    let showRunning = state.runningSessions > 1 || (state.runningSessions == 1 && (hasPending || state.phase == nil))
    if hasPending || showRunning || state.completedUnread > 0 {
      HStack(spacing: 14) {
        if state.pendingApprovals > 0 {
          Label(String(state.pendingApprovals), systemImage: "hand.raised")
        }
        if state.pendingQuestions > 0 {
          Label(String(state.pendingQuestions), systemImage: "questionmark.bubble")
        }
        if showRunning {
          Label(String(state.runningSessions), systemImage: "play.circle")
        }
        if state.completedUnread > 0 {
          Label(String(state.completedUnread), systemImage: "tray")
        }
      }.monospacedDigit()
    }
  }

  private func badge(_ state: HostAttentionAttributes.ContentState) -> some View {
    let pending = state.pendingApprovals + state.pendingQuestions
    let remaining = state.runningSessions > 0 ? state.runningSessions : state.completedUnread
    return Text(verbatim: String(pending > 0 ? pending : remaining))
      .foregroundStyle(pending > 0 ? Color.orange : Color.primary)
      .monospacedDigit()
  }
}
