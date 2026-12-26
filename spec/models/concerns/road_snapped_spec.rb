# frozen_string_literal: true

require 'rails_helper'

RSpec.describe RoadSnapped do
  let(:track) do
    create(:track, original_path: 'LINESTRING(13.40 52.50, 13.41 52.51)').tap do |track|
      track.update_columns(matched_path: 'LINESTRING(13.40 52.50, 13.41 52.50, 13.41 52.51)',
                           matched_confidence: 0.9, matched_at: 1.day.ago)
      track.reload
    end
  end

  it 'drops the snapped line and matches again when the recorded line changes' do
    expect { track.update!(original_path: 'LINESTRING(13.40 52.50, 13.42 52.52)') }
      .to have_enqueued_job(Tracks::MapMatchJob).with(track.id)

    expect(track.reload).to have_attributes(matched_path: nil, matched_confidence: nil, matched_at: nil)
  end

  it 'keeps the snapped line when anything else changes' do
    expect { track.update!(distance: track.distance + 1) }.not_to have_enqueued_job(Tracks::MapMatchJob)

    expect(track.reload.matched_path).to be_present
  end
end
