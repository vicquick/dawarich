# frozen_string_literal: true

# vicquick fork: the line snapped to real streets (matched_path) is computed
# from the recorded points. When those change, e.g. because a point was dragged
# or removed, the old snapped line no longer belongs to the track: drop it, so
# the map falls back to the recorded line, and match again.
module RoadSnapped
  extend ActiveSupport::Concern

  included do
    before_update :discard_stale_match, if: :will_save_change_to_original_path?
    after_update_commit :match_again
  end

  private

  def discard_stale_match
    return if matched_at.nil?

    self.matched_path = nil
    self.matched_confidence = nil
    self.matched_uses = nil
    self.matched_at = nil
    @match_outdated = true
  end

  def match_again
    return unless @match_outdated

    @match_outdated = false
    Tracks::MapMatchJob.perform_later(id)
  end
end
