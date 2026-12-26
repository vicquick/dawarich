# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Base map previews in the Layers menu', type: :request do
  let(:previews) do
    sign_in create(:user)
    get map_v2_path
    Nokogiri::HTML(response.body).css('.layers-chip').to_h do |chip|
      [chip['data-basemap'], chip.at_css('.layers-chip__thumb')['style']]
    end
  end

  # The tile server answers these with an "API KEY REQUIRED" picture.
  it 'serves the light and dark previews itself' do
    expect(previews['white']).to match(%r{url\('/assets/layer_previews/basemap_light[^']*\.svg'\)})
    expect(previews['dark']).to match(%r{url\('/assets/layer_previews/basemap_dark[^']*\.svg'\)})
  end
end
